#!/usr/bin/env node
/**
 * wasurenagusa-consolidate-all
 * 全アクティブプロジェクトのメモリを一括で再統合する。
 * launchd/cron から毎日深夜2時に実行される想定。
 */

import { basename } from "path";
import { statSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { writeFile } from "fs/promises";
import Database from "better-sqlite3";
import { asL2Distance, cosineSimThreshold, l2ToCosineSim } from "../vector/distance-types.js";
import { ActiveProjectsTracker } from "../active-projects.js";
import { SQLiteStorage } from "../storage/sqlite.js";
import {
  isConsolidationStaleSqlite,
  isConfigConsolidationStaleSqlite,
} from "../consolidator/staleness.js";
import { computeCapSweep } from "../consolidator/cap-sweep.js";
import type { CapSweepCandidate } from "../consolidator/cap-sweep.js";
import { computeForgettingSweep, applyForgettingSweep } from "../consolidator/forgetting-sweep.js";
import type { ForgettingSweepCandidate, ForgettingApplyResult } from "../consolidator/forgetting-sweep.js";
import { runDreamGenerationForProject } from "./dream-worker.js";
import { config, getCliMemoryDirectory, getMemoryPath } from "../config.js";
import { runSceneFeedback } from "../scenes/feedback.js";
import { listSceneFiles, SCENE_FEEDBACK_DIRECTORY } from "../scenes/files.js";
import { DAY_MS } from "../scenes/period.js";
import { findProjectRoot } from "../utils/projectRoot.js";
import { isMainModule } from "../utils/cli-entry.js";
import { increment } from "../observability/counters.js";
import { generateJstDatePart, generateJstTimestamp } from "../utils/operation-logger.js";
import type { GenerateTextFn } from "../llm/provider.js";
import type { ActiveProject, MemoryEntry } from "../types.js";

/** 夜間統合dry-runレポートのファイル名（各プロジェクトの.wasurenagusa配下） */
export const DRY_RUN_REPORT_FILE = "consolidation-dryrun-report.json";

export interface ConsolidationDryRunReport {
  generatedAt: string;
  project: string;
  dont: {
    stale: boolean;
    aliveEntryCount: number;
    clusterCount: number;
    dupClusterCount: number;
  };
  config: {
    stale: boolean;
    entryCount: number;
  };
  /** カテゴリ別上限の dry-run 判定（退避は実行せず候補件数/idのみ） */
  capSweep: {
    cap: number;
    totalArchiveCandidateCount: number;
    categories: CapSweepCandidate[];
  };
  /**
   * 忘却（長期未参照）の dry-run 判定（退避は実行せず候補件数/id・欠損内訳のみ）。
   * neverTrackedCount 側は last_read_at 未計測（移行直後）で updated_at にフォールバックした代理指標。
   */
  forgettingSweep: {
    windowDays: number;
    totalCandidateCount: number;
    categories: ForgettingSweepCandidate[];
  };
}

function log(message: string): void {
  process.stderr.write(message + "\n");
}

/**
 * 1プロジェクトのメモリ統合をdry-runで実行する（design.md Phase 0 ⑤、タスク0.8）。
 *
 * 【Phase 0止血】統合（dont重複排除・config要約）の書き込み（memoriesへのマージ結果保存・
 * 原本の論理削除・統合キャッシュ〔SQLite consolidated テーブル・consolidated-*.jsonファイル〕
 * への永続化）は停止する。クラスタリング計算・候補件数の算出（読み取り専用）は維持し、
 * 結果を各プロジェクトの .wasurenagusa/consolidation-dryrun-report.json へレポート出力する。
 * 追記型マージへの再設計（Phase 3）まで、この関数は書き込みを一切行わない。
 *
 * 鮮度判定・エントリ読み出しは SQLite を真実源とする（v2 経路）。
 * memory_save は SQLite のみに書き込み、SQLiteStorage.initialize() が起動時に
 * 旧 Markdown(v1) を SQLite へ自動移行するため、Markdown 運用環境のデータも
 * SQLite 側に存在する。よって SQLite を見れば後方互換を保てる。
 * 旧ファイル版の鮮度判定は dont.md / config.md が物理的に無いと false を返すため、
 * Markdown ファイルを持たない SQLite-only 環境（Windows 等）でも本関数は正しく動作する。
 *
 * generateTextFn は統合（dont/config）では使用しない（dry-run中はLLM呼び出し自体をしない）。
 * F3夢生成（統合とは別系統の書き込み。design.mdのdry-run対象外）にのみ引き続き使用する。
 */
export async function consolidateProject(
  projectPath: string,
  options: { generateTextFn?: GenerateTextFn } = {},
): Promise<void> {
  const { generateTextFn } = options;
  const currentProject = basename(projectPath);
  const memoryPath = getMemoryPath(projectPath);
  const dbPath = join(memoryPath, config.sqliteFile);

  const report: ConsolidationDryRunReport = {
    generatedAt: generateJstTimestamp(),
    project: currentProject,
    dont: { stale: false, aliveEntryCount: 0, clusterCount: 0, dupClusterCount: 0 },
    config: { stale: false, entryCount: 0 },
    capSweep: { cap: config.maxEntriesPerCategory, totalArchiveCandidateCount: 0, categories: [] },
    forgettingSweep: { windowDays: config.forgettingWindowDays, totalCandidateCount: 0, categories: [] },
  };

  const storage = new SQLiteStorage(dbPath);
  storage.initialize(memoryPath);
  try {
    // dont統合の分析（embeddingベースのクラスタリングで「同一テーマ重複」候補を検出する。
    // 書き込みはしない＝クラスタ数・重複候補件数をレポートへ記録するのみ）
    const dontStale = isConsolidationStaleSqlite(storage);
    report.dont.stale = dontStale;
    if (dontStale) {
      const dontEntries: MemoryEntry[] = storage.readAliveDontEntries(currentProject);
      report.dont.aliveEntryCount = dontEntries.length;

      // クラスタリング: 各 entry の embedding を取得し、greedy に類似 entry を集める
      // multilingual-e5-small の距離分布に合わせた再較正値・実運用で要チューニング。
      // 旧モデル(all-MiniLM-L6-v2)の距離分布(最近傍平均0.7)を前提にした0.6は、新モデルの
      // 距離分布(最近傍平均0.32へ収縮)ではほぼ弁別せず過統合の懸念があるため、保守的に絞った。
      // 統合候補の類似判定はコサイン類似度の型で行う（尺度取り違え防止・タスク3.4）。
      // 従来のL2距離閾値0.25と同じ決定境界を保つため cos = 1 - L2^2/2 で換算した
      // 0.96875 を等価なコサイン類似度閾値として用いる（値そのものの較正はタスク3.6）。
      // 近傍探索は対象カテゴリ(dont)で事前に絞り込み、近傍枠の浪費を無くす（型付き閾値経由）。
      const SIM_COSINE_THRESHOLD = cosineSimThreshold(l2ToCosineSim(asL2Distance(0.25)).value);
      const clusters: MemoryEntry[][] = [];
      const assigned = new Set<string>();
      for (const entry of dontEntries) {
        if (assigned.has(entry.id)) continue;
        const eEmb = storage.getEmbedding(entry.id);
        const cluster = [entry];
        assigned.add(entry.id);
        if (eEmb) {
          const similar = storage.searchVectorsByCategory(eEmb, "dont", SIM_COSINE_THRESHOLD, 30);
          for (const r of similar) {
            if (assigned.has(r.id) || r.id === entry.id) continue;
            const candidate = dontEntries.find(e => e.id === r.id);
            if (candidate) {
              cluster.push(candidate);
              assigned.add(r.id);
            }
          }
        }
        clusters.push(cluster);
      }

      // クラスタ size>=2 が重複統合の候補（dry-run中はLLMマージ・memories書き込みを行わない）
      const dupClusters = clusters.filter(c => c.length >= 2);
      report.dont.clusterCount = clusters.length;
      report.dont.dupClusterCount = dupClusters.length;
      log(`[consolidate-all] dry-run ${currentProject}: dont clusters=${clusters.length} dupCandidates=${dupClusters.length}（書き込みなし）`);
    }

    // config統合の分析（候補件数のみレポートへ記録。書き込みはしない）
    const configStale = isConfigConsolidationStaleSqlite(storage);
    report.config.stale = configStale;
    if (configStale) {
      const configEntries = storage.readConfigEntries(currentProject);
      report.config.entryCount = configEntries.length;
      log(`[consolidate-all] dry-run ${currentProject}: config candidates=${configEntries.length}（書き込みなし）`);
    }

    // 抑制装置（カテゴリ別上限）の dry-run 判定（読み取り専用・SELECTのみ）。
    // 記憶レコードへの archive/delete/update は一切行わず、「もし退避したら何件・どの id か」
    // をレポートへ記録するだけに徹する。cap の実退避（state 変更）は別増分（Phase 3）。
    // 忘却（長期未参照の退避）は本増分では未搭載（信頼できる最終参照配線を敷く次増分で実装）。
    // 別コネクション（readonly）で読む: cap-sweep の純関数は与えられた DB を SELECT するだけで、
    // 統合本体（storage）とは分離しておく。
    const sweepDb = new Database(dbPath, { readonly: true });
    try {
      const capCategories = computeCapSweep(sweepDb, config.maxEntriesPerCategory);
      report.capSweep.cap = config.maxEntriesPerCategory;
      report.capSweep.categories = capCategories;
      report.capSweep.totalArchiveCandidateCount = capCategories.reduce(
        (sum, c) => sum + c.archiveCandidateCount,
        0,
      );
      log(
        `[consolidate-all] dry-run ${currentProject}: capSweep candidates=${report.capSweep.totalArchiveCandidateCount}（書き込みなし）`,
      );

      // 忘却（長期未参照）の dry-run 判定（読み取り専用・SELECTのみ・cap-sweep と同じ readonly 接続を再利用）。
      // 参照時刻 COALESCE(last_read_at, updated_at) が窓より古い active 行を候補として列挙するだけで、
      // state 変更・削除は一切行わない。移行直後の last_read_at=NULL 行は neverTrackedCount に分離集計する。
      const forgettingCategories = computeForgettingSweep(sweepDb, config.forgettingWindowDays);
      report.forgettingSweep.windowDays = config.forgettingWindowDays;
      report.forgettingSweep.categories = forgettingCategories;
      report.forgettingSweep.totalCandidateCount = forgettingCategories.reduce(
        (sum, c) => sum + c.candidateCount,
        0,
      );
      log(
        `[consolidate-all] dry-run ${currentProject}: forgettingSweep candidates=${report.forgettingSweep.totalCandidateCount}（書き込みなし）`,
      );
    } finally {
      sweepDb.close();
    }
  } finally {
    storage.close();
  }

  await writeFile(join(memoryPath, DRY_RUN_REPORT_FILE), JSON.stringify(report, null, 2), "utf-8");

  // 可観測性カウンタ（タスク0.9、R-M1）: 統合候補件数（dont重複クラスタ＋config候補）を記録する
  await increment(memoryPath, "consolidation_count", report.dont.dupClusterCount + report.config.entryCount);

  // F3: 夢生成（夜間バッチ後段。統合とは別系統の書き込みのためdry-run対象外。
  // 直近24h以内にdreamがあればスキップ、fail-open）
  try {
    const dreamResult = await runDreamGenerationForProject({
      memoryPath,
      projectRoot: projectPath,
      generateTextFn,
    });
    if (dreamResult) {
      log(`[consolidate-all] dream generated for ${currentProject}: ${dreamResult.title}`);
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    log(`[consolidate-all] dream generation failed (${currentProject}): ${message}`);
  }
}

/**
 * 忘却の実退避（archive）を1プロジェクトへ適用する（可逆・物理削除なし）。
 *
 * 夜間の測定関数 consolidateProject は全カラムスナップショット＋破壊メソッドspyの二重ガードで
 * write-zero を厳守する「測定」の場である。実際に忘れる（state='archived' への遷移）はその不変条件を
 * 壊さないよう、測定と分離したこの apply 経路に置き、書き込み可能な別接続で行う。
 * 候補選定・保護種別除外・windowDays<=0 無効化は applyForgettingSweep（forgetting-sweep.ts）が
 * computeForgettingSweep を流用して単一の真実源に保つ。
 *
 * config.forgettingApply=false のときは何もしない（archivedCount=0 を返す）。
 */
export function applyForgettingForProject(projectPath: string): ForgettingApplyResult {
  const memoryPath = getMemoryPath(projectPath);
  const dbPath = join(memoryPath, config.sqliteFile);

  if (!config.forgettingApply) {
    return {
      windowDays: config.forgettingWindowDays,
      archivedCount: 0,
      neverTrackedCount: 0,
      archivedIds: [],
      perCategory: [],
      nightlyCap: config.forgettingNightlyCap,
      capped: false,
      deferredCount: 0,
    };
  }

  const storage = new SQLiteStorage(dbPath);
  storage.initialize(memoryPath);
  try {
    const result = applyForgettingSweep(storage, config.forgettingWindowDays, config.forgettingNightlyCap);
    log(
      `[consolidate-all] forgetting apply ${basename(projectPath)}: archived=${result.archivedCount}` +
        `（うち移行直後の代理指標=${result.neverTrackedCount}・window=${result.windowDays}日・可逆論理退避` +
        `・cap=${result.nightlyCap}${result.capped ? `・上限到達で翌晩へ持ち越し=${result.deferredCount}件` : ""}）`,
    );
    return result;
  } finally {
    storage.close();
  }
}

async function getNightlySceneFeedbackDays(memoryPath: string, now: Date): Promise<number> {
  const directory = join(memoryPath, SCENE_FEEDBACK_DIRECTORY);
  const today = Date.parse(generateJstDatePart(now));
  for (const filename of (await listSceneFiles(directory)).sort().reverse()) {
    if (!/^\d{4}-\d{2}-\d{2}\.json$/u.test(filename)) continue;
    const date = filename.slice(0, 10);
    const resultAt = Date.parse(date);
    if (!Number.isFinite(resultAt) || resultAt >= today || new Date(resultAt).toISOString().slice(0, 10) !== date) continue;
    if (statSync(join(directory, filename), { throwIfNoEntry: false })?.isFile()) return (today - resultAt) / DAY_MS;
  }
  return 1;
}

async function runNightlySceneFeedback(projects: readonly ActiveProject[]): Promise<void> {
  if (process.env.WASURENAGUSA_SCENE_JUDGE !== "jev") return;
  const now = new Date();
  const targets: Array<ActiveProject | undefined> = [...projects];
  if (targets.length === 0) targets.push(undefined);
  const seen = new Set<string>();
  for (const project of targets) {
    try {
      let memoryPath: string;
      if (project === undefined) {
        memoryPath = getCliMemoryDirectory(findProjectRoot(process.cwd()));
      } else {
        memoryPath = getMemoryPath(project.path);
      }
      if (seen.has(memoryPath)) continue;
      seen.add(memoryPath);
      const days = await getNightlySceneFeedbackDays(memoryPath, now);
      const { period, sessionsSeen, unreadableSessions, counts, regressionCasesAdded } = await runSceneFeedback(memoryPath, days, false, now);
      log(`[consolidate-all] scene feedback: ${JSON.stringify({ period, sessionsSeen, unreadableSessions, counts, regressionCasesAdded })}`);
    } catch {
      log("[consolidate-all] scene feedback failed");
    }
  }
}

export async function main(): Promise<void> {
  const schedulerDir = join(homedir(), ".wasurenagusa", "scheduler");
  const tracker = new ActiveProjectsTracker(schedulerDir);
  let projects: ActiveProject[] = [];
  try {
    projects = await tracker.getActiveProjects();
    await consolidateActiveProjects(projects);
  } finally {
    await runNightlySceneFeedback(projects);
  }
}

async function consolidateActiveProjects(projects: readonly ActiveProject[]): Promise<void> {
  // 統合はdry-run化されておりLLM呼び出しは行わない（consolidateProjectのJSDoc参照）ため、
  // APIキーの有無に関わらず処理を実行する。夢生成（F3）はAPIキー無し環境ではプロバイダ側で
  // fail-openする（consolidateProject内のcatchで捕捉・ログのみ）。
  if (projects.length === 0) {
    log("[consolidate-all] No active projects found.");
    return;
  }

  log(`[consolidate-all] Processing ${projects.length} project(s)...`);

  for (const project of projects) {
    log(`[consolidate-all] ${project.name}`);
    try {
      await consolidateProject(project.path);
      // 測定（dry-run レポート）の後に、忘却の実退避を適用する（config.forgettingApply=true のとき）。
      // 測定と退避を分離することで consolidateProject の write-zero 不変条件を保ったまま実発動する。
      applyForgettingForProject(project.path);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      log(`[consolidate-all] ERROR (${project.name}): ${message}`);
    }
  }

  log("[consolidate-all] Done.");
}

// import 時に main を実行しない（テストから consolidateProject を import できるように）。
// bin(symlink) 経由でも起動するよう realpath 比較する isMainModule を使う。
if (isMainModule(import.meta.url)) {
  main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    log(`[consolidate-all] Fatal: ${message}`);
    process.exit(1);
  });
}
