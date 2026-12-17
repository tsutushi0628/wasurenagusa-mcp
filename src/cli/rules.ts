#!/usr/bin/env node
/**
 * wasurenagusa-rules: 明示規則の CLI。
 *   inject-sub --project P --query "依頼文"   サブ・Codex 招聘向けの規則文（ID なし）
 *   import-rulings <rulings.json> [--apply]    旧指摘リストの取り込み（既定 dry-run）
 *   record --rule R --scene S [--quote Q] [--project P]
 *   list [--project P]
 */
import { readFileSync } from "fs";
import { basename, join } from "path";
import { SQLiteStorage } from "../storage/sqlite.js";
import { config, getMemoryPath } from "../config.js";
import { countExplicitRules, recordExplicitRule, renderRulesForSubagent, findExplicitRules } from "../corrections/explicit.js";
import { logSceneSelection } from "../scenes/log.js";
import { scoreRegressionCases } from "../scenes/regression.js";
import { appendSceneOutput, renderScenes } from "../scenes/render.js";
import { buildSceneReport, formatSceneReport } from "../scenes/report.js";
import { selectScenes, type SceneSelection } from "../scenes/select.js";
import { loadScenes } from "../scenes/store.js";
import { findProjectRoot } from "../utils/projectRoot.js";
import { isDirectRun } from "../utils/cli-entry.js";

const RULES_USAGE = "usage: wasurenagusa-rules inject-sub|import-rulings|record|list|scene-check|scene-list|scene-score|scene-report\n";
const INJECT_SUB_SCENE_JUDGE_TIMEOUT_MS = 2500;

function parseArgs(argv: string[]): { command: string; positional: string[]; flags: Record<string, string | true> } {
  const [command = "", ...rest] = argv;
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index];
    if (argument.startsWith("--")) {
      const key = argument.slice(2);
      const next = rest[index + 1];
      if (next !== undefined && !next.startsWith("--")) { flags[key] = next; index += 1; } else flags[key] = true;
    } else positional.push(argument);
  }
  return { command, positional, flags };
}

function flag(flags: Record<string, string | true>, key: string): string | undefined {
  const value = flags[key];
  return typeof value === "string" ? value : undefined;
}

function openStorage(): { storage: SQLiteStorage; project: string; memoryPath: string } {
  const projectRoot = findProjectRoot(process.cwd());
  const memoryPath = getMemoryPath(projectRoot);
  const storage = SQLiteStorage.openExistingForHook(join(memoryPath, config.sqliteFile), { mode: "auto" });
  return { storage, project: basename(projectRoot), memoryPath };
}

interface LegacyRuling {
  id: string; rule: string; scene?: string | null; quotes: Array<{ date: string; text: string }>;
  scope: string; project: string | null; status: string; recur: number; last_seen: string;
}

export function importRulings(storage: SQLiteStorage, json: { rulings: LegacyRuling[] }, apply: boolean): string {
  const before = storage.runCorrectionTransaction(({ db }) => countExplicitRules(db));
  let rules = 0; let quotes = 0; let created = 0; let skipped = 0;
  const problems: string[] = [];
  for (const ruling of json.rulings) {
    if (!ruling.rule?.trim()) { skipped += 1; continue; }
    rules += 1;
    const scene = (ruling.scene && ruling.scene.trim()) || ruling.rule;
    const quoteList = ruling.quotes.length > 0 ? ruling.quotes : [{ date: ruling.last_seen, text: "" }];
    quotes += ruling.quotes.length;
    if (!apply) continue;
    try {
      quoteList.forEach((quote, index) => {
        const result = recordExplicitRule(storage, {
          rule: ruling.rule, scene, quote: quote.text, project: ruling.project,
          at: `${quote.date}T00:00:00.000Z`, quoteDate: quote.date, sourceKind: "legacy_import",
          occurrenceBonus: index === quoteList.length - 1 ? Math.max(0, ruling.recur) : 0,
        });
        if (index === 0 && result.created) created += 1;
      });
    } catch (error) {
      problems.push(`${ruling.rule.slice(0, 40)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const after = storage.runCorrectionTransaction(({ db }) => countExplicitRules(db));
  const lines = [
    `${apply ? "apply" : "dry-run"}: 規則 ${rules} 件、引用 ${quotes} 件、規則文なしで飛ばした ${skipped} 件`,
    `束 ${before.bundles} → ${after.bundles}（新規 ${created}）、根拠 ${before.evidence} → ${after.evidence}`,
  ];
  if (problems.length > 0) lines.push(`失敗 ${problems.length} 件`, ...problems);
  return lines.join("\n");
}

async function checkScenes(flags: Record<string, string | true>): Promise<number> {
  const text = flag(flags, "text");
  const { kind = "prompt" } = flags;
  if (text === undefined || (kind !== "prompt" && kind !== "delegation")) {
    process.stderr.write(RULES_USAGE);
    return 2;
  }
  const memoryPath = getMemoryPath(findProjectRoot(process.cwd()));
  const selection = await selectScenes({ memoryPath, text, kind, deadlineAt: Infinity });
  const { emittedSceneIds: selectedSceneIds } = renderScenes(selection.selected, []);
  const { route, assessments } = selection;
  if (flags.json === true) {
    process.stdout.write(`${JSON.stringify({ route, assessments, selectedSceneIds })}\n`);
  } else {
    const lines = assessments.map((assessment) => {
      if ("probability" in assessment) return `${assessment.id}\t${assessment.probability}`;
      return `${assessment.id}\t${assessment.keywordMatch}`;
    });
    process.stdout.write([route, ...lines, `selectedSceneIds\t${JSON.stringify(selectedSceneIds)}`, ""].join("\n"));
  }
  await logSceneSelection(memoryPath, kind, selection, selectedSceneIds);
  return 0;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const startedAt = Date.now();
  const { command, positional, flags } = parseArgs(argv);
  if (command === "inject-sub") {
    const projectRoot = findProjectRoot(process.cwd());
    const project = basename(projectRoot);
    const memoryPath = getMemoryPath(projectRoot);
    let query = flag(flags, "query");
    if (query === undefined) query = "";
    let storage: SQLiteStorage | undefined;
    let output: string;
    try {
      storage = SQLiteStorage.openExistingForHook(join(memoryPath, config.sqliteFile), { mode: "auto" });
      output = renderRulesForSubagent(storage, { project: flag(flags, "project") ?? project, query, limit: Number(flag(flags, "limit") ?? 5) });
    } catch {
      output = "";
    } finally {
      storage?.close();
    }

    const sceneStartedAt = Date.now();
    let selection: SceneSelection | undefined;
    let emittedSceneIds: string[] = [];
    try {
      selection = await selectScenes({
        memoryPath, text: query, kind: "delegation", deadlineAt: startedAt + INJECT_SUB_SCENE_JUDGE_TIMEOUT_MS,
      });
      const sceneRender = renderScenes(selection.selected, output.split(/\r\n?|\n/u));
      output = appendSceneOutput(output, sceneRender.text);
      emittedSceneIds = sceneRender.emittedSceneIds;
    } catch {
      // 既存の指摘を優先するため、場面の処理失敗は出力に反映しない。
    }
    if (output) process.stdout.write(`${output}\n`);
    if (selection) {
      await logSceneSelection(memoryPath, "delegation", selection, emittedSceneIds);
    } else {
      await logSceneSelection(memoryPath, "delegation", {
        route: "none", durationMs: Date.now() - sceneStartedAt, askedSceneCount: 0,
      }, []);
    }
    return 0;
  }
  if (command === "scene-check") return checkScenes(flags);
  if (command === "scene-list") {
    const scenes = await loadScenes(getMemoryPath(findProjectRoot(process.cwd())));
    const rows = scenes.map(({ id, title, notes, enabled }) => `${id}\t${title}\t${notes.length}\t${enabled}`);
    if (rows.length > 0) process.stdout.write(`${rows.join("\n")}\n`);
    return 0;
  }
  if (command === "scene-score") {
    if (positional.length > 0 || Object.keys(flags).some((key) => key !== "json") ||
      (flags.json !== undefined && flags.json !== true)) {
      process.stderr.write(RULES_USAGE);
      return 2;
    }
    let score: Awaited<ReturnType<typeof scoreRegressionCases>>;
    try {
      score = await scoreRegressionCases(getMemoryPath(findProjectRoot(process.cwd())));
    } catch {
      process.stderr.write(`[${command}] 実行失敗\n`);
      return 1;
    }
    if (flags.json === true) {
      process.stdout.write(`${JSON.stringify(score)}\n`);
    } else {
      const lines = [
        `正しく出た\t${score.correct}`, `逃した\t${score.missed}`, `余分\t${score.extra}`, `採点から外した\t${score.skipped}`,
        ...score.mismatches.map(({ caseNumber, missed, extra }) =>
          `${caseNumber}\t逃した\t${JSON.stringify(missed)}\t余分\t${JSON.stringify(extra)}`),
      ];
      process.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  }
  if (command === "scene-report") {
    let weeks = 4;
    if (flags.weeks !== undefined) weeks = Number(flag(flags, "weeks"));
    if (positional.length > 0 || Object.keys(flags).some((key) => key !== "json" && key !== "weeks") ||
      (flags.json !== undefined && flags.json !== true) || !Number.isSafeInteger(weeks) || weeks < 1) {
      process.stderr.write(RULES_USAGE);
      return 2;
    }
    const report = await buildSceneReport(getMemoryPath(findProjectRoot(process.cwd())), weeks, new Date());
    if (flags.json === true) {
      process.stdout.write(`${JSON.stringify(report)}\n`);
    } else {
      process.stdout.write(formatSceneReport(report));
    }
    return 0;
  }
  if (command === "import-rulings") {
    const path = positional[0];
    if (!path) { process.stderr.write("rulings.json のパスが要る\n"); return 2; }
    const json = JSON.parse(readFileSync(path, "utf8")) as { rulings: LegacyRuling[] };
    const { storage } = openStorage();
    try { process.stdout.write(`${importRulings(storage, json, flags.apply === true)}\n`); return 0; } finally { storage.close(); }
  }
  if (command === "record") {
    const { storage } = openStorage();
    try {
      const result = recordExplicitRule(storage, { rule: flag(flags, "rule") ?? "", scene: flag(flags, "scene") ?? "", quote: flag(flags, "quote"), project: flag(flags, "project") ?? null });
      process.stdout.write(`${result.created ? "覚えた" : "原文を足した"}: ${result.rule}\n`);
      return 0;
    } finally { storage.close(); }
  }
  if (command === "list") {
    const { storage, project } = openStorage();
    try {
      const rows = findExplicitRules(storage, flag(flags, "query") ?? "", flag(flags, "project") ?? project, Number(flag(flags, "limit") ?? 20));
      process.stdout.write(rows.map((row) => `- ${row.rule_text}（場面: ${row.title}）`).join("\n") + (rows.length ? "\n" : ""));
      return 0;
    } finally { storage.close(); }
  }
  process.stderr.write(RULES_USAGE);
  return 2;
}

if (isDirectRun(process.argv[1], import.meta.url)) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
