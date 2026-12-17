import { linkSync, lstatSync, renameSync, unlinkSync, type Stats } from "node:fs";
import { open, readFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { readSceneJson, sceneRecord, writeSceneJson } from "./files.js";
import { renderScenes } from "./render.js";
import { selectScenes } from "./select.js";

const REGRESSION_FILENAME = "scenes-regression.json";
const REGRESSION_VERSION = 1;
const REGRESSION_LOCK_MAX_AGE_MS = 10 * 60 * 1000;

export interface SceneRegressionCase {
  text: string;
  expect: string[];
  source: "manual" | "auto";
  addedAt: string;
  note?: string;
}

interface SceneRegressionScore {
  correct: number;
  missed: number;
  extra: number;
  skipped: number;
  mismatches: Array<{ caseNumber: number; missed: string[]; extra: string[] }>;
}

interface RegressionAppendResult {
  regressionCasesAdded: number;
  regressionAppendSkipped: number;
}

function isRegressionCase(value: unknown): value is SceneRegressionCase {
  const row = sceneRecord(value);
  if (!row) return false;
  return typeof row.text === "string" && Array.isArray(row.expect) &&
    row.expect.every((id) => typeof id === "string" && id.length > 0) &&
    (row.source === "manual" || row.source === "auto") &&
    typeof row.addedAt === "string" && /^\d{4}-\d{2}-\d{2}T/u.test(row.addedAt) &&
    Number.isFinite(Date.parse(row.addedAt)) &&
    (row.note === undefined || typeof row.note === "string");
}

async function readRegressionRows(path: string): Promise<unknown[] | undefined> {
  const value = await readSceneJson(path, { strictUtf8: true });
  if (value === undefined && lstatSync(path, { throwIfNoEntry: false }) === undefined) return [];
  const table = sceneRecord(value);
  if (table?.version !== REGRESSION_VERSION || !Array.isArray(table.cases)) return undefined;
  return table.cases;
}

export async function loadRegressionCases(memoryPath: string): Promise<SceneRegressionCase[]> {
  const cases = await readRegressionRows(join(memoryPath, REGRESSION_FILENAME));
  if (!cases?.every(isRegressionCase)) return [];
  return cases;
}

function isCurrentLock(path: string, identity: Stats): boolean {
  const current = lstatSync(path, { throwIfNoEntry: false });
  return current?.dev === identity.dev && current.ino === identity.ino && current.mtimeMs === identity.mtimeMs;
}

async function acquireRegressionLock(path: string): Promise<FileHandle | undefined> {
  try {
    return await open(path, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isFile()) return undefined;
    let createdAt = Date.parse((await readFile(path, "utf8")).trim());
    if (!Number.isFinite(createdAt)) createdAt = existing.mtimeMs;
    // 時計が戻って未来の時刻になったロックも、10分より離れていれば古い物として扱う。
    if (Math.abs(Date.now() - createdAt) <= REGRESSION_LOCK_MAX_AGE_MS || !isCurrentLock(path, existing)) return undefined;
    // 消さずに別名へ移す。移せた1プロセスだけが取り直す。
    const stalePath = `${path}.stale-${process.pid}-${Date.now()}`;
    try {
      renameSync(path, stalePath);
    } catch {
      return undefined;
    }
    const moved = lstatSync(stalePath);
    if (moved.dev !== existing.dev || moved.ino !== existing.ino) {
      // 確かめたあとに別のプロセスが取り直した新しいロックを移してしまった。元の名前に戻して譲る。
      try {
        linkSync(stalePath, path);
      } catch {
        // 元の名前がもう使われている。戻さない。
      }
      unlinkSync(stalePath);
      return undefined;
    }
    unlinkSync(stalePath);
  }
  try {
    return await open(path, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return undefined;
    throw error;
  }
}

export async function appendRegressionCases(
  memoryPath: string, candidates: readonly SceneRegressionCase[],
): Promise<RegressionAppendResult> {
  let result = { regressionCasesAdded: 0, regressionAppendSkipped: candidates.length };
  if (candidates.length === 0) return result;
  const path = join(memoryPath, REGRESSION_FILENAME);
  const lockPath = `${path}.lock`;
  try {
    const lock = await acquireRegressionLock(lockPath);
    if (!lock) return result;
    try {
      await lock.writeFile(`${new Date().toISOString()}\n`, "utf8");
      const cases = await readRegressionRows(path);
      if (!cases?.every(isRegressionCase)) return result;
      const knownTexts = new Set(cases.map(({ text }) => text));
      let added = 0;
      for (const candidate of candidates) {
        if (knownTexts.has(candidate.text)) continue;
        cases.push(candidate);
        knownTexts.add(candidate.text);
        added += 1;
      }
      if (added > 0) {
        if (!isCurrentLock(lockPath, await lock.stat())) return result;
        await writeSceneJson(path, { version: REGRESSION_VERSION, cases });
      }
      result = { regressionCasesAdded: added, regressionAppendSkipped: 0 };
    } finally {
      try {
        if (isCurrentLock(lockPath, await lock.stat())) unlinkSync(lockPath);
      } finally {
        await lock.close();
      }
    }
  } catch {
    return result;
  }
  return result;
}

export async function scoreRegressionCases(memoryPath: string): Promise<SceneRegressionScore> {
  const score: SceneRegressionScore = { correct: 0, missed: 0, extra: 0, skipped: 0, mismatches: [] };
  const cases = await readRegressionRows(join(memoryPath, REGRESSION_FILENAME));
  if (!cases) throw new Error(`Invalid ${REGRESSION_FILENAME}`);
  for (const [index, entry] of cases.entries()) {
    if (!isRegressionCase(entry)) {
      score.skipped += 1;
      continue;
    }
    const selection = await selectScenes({ memoryPath, text: entry.text, kind: "prompt", deadlineAt: Infinity });
    if (selection.route === "fallback") {
      score.skipped += 1;
      continue;
    }
    const actual = new Set(renderScenes(selection.selected, []).emittedSceneIds);
    const expected = new Set(entry.expect);
    const missed = [...expected].filter((id) => !actual.has(id));
    const extra = [...actual].filter((id) => !expected.has(id));
    score.correct += expected.size - missed.length;
    score.missed += missed.length;
    score.extra += extra.length;
    if (missed.length > 0 || extra.length > 0) score.mismatches.push({ caseNumber: index + 1, missed, extra });
  }
  return score;
}
