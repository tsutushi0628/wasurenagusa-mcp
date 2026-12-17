import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { config } from "../config.js";
import { generateJstDatePart, generateJstTimestamp } from "../utils/operation-logger.js";
import { listSceneFiles, readSceneJsonLines } from "./files.js";
import type { SceneKind, SceneSelection } from "./select.js";

const SCENE_LOG_PREFIX = "scene-judge-";

interface PromptLogContext {
  sessionId: string;
  transcriptPath: string | null;
  alreadyEmittedSceneIds: readonly string[];
}

interface SceneLogRow {
  at: number;
  kind: SceneKind;
  emittedSceneIds: string[];
  alreadyEmittedSceneIds: string[];
  sessionId?: string;
  transcriptPath?: string;
}

export async function logSceneSelection(
  memoryPath: string,
  kind: SceneKind,
  { route, durationMs, askedSceneCount }: Pick<SceneSelection, "route" | "durationMs" | "askedSceneCount">,
  emittedSceneIds: readonly string[],
  promptContext?: PromptLogContext,
): Promise<void> {
  try {
    const now = new Date();
    const logsDir = join(memoryPath, config.categoryFiles.log);
    const path = join(logsDir, `${SCENE_LOG_PREFIX}${generateJstDatePart(now)}.jsonl`);
    const entry = { ts: generateJstTimestamp(now), kind, route, durationMs, askedSceneCount, emittedSceneIds };
    if (kind === "prompt" && promptContext) {
      const { sessionId, transcriptPath, alreadyEmittedSceneIds } = promptContext;
      Object.assign(entry, { sessionId, transcriptPath, alreadyEmittedSceneIds });
    }
    try {
      await mkdir(logsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    await appendFile(path, `${JSON.stringify(entry)}\n`, "utf8");
  } catch {
    return;
  }
}

function readSceneIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((id): id is string => typeof id === "string" && id.length > 0);
}

export async function* readSceneSelections(memoryPath: string, since: number, until: number): AsyncGenerator<SceneLogRow> {
  if (since >= until) return;
  const logsDir = join(memoryPath, config.categoryFiles.log);
  const firstFile = `${SCENE_LOG_PREFIX}${generateJstDatePart(new Date(since))}.jsonl`;
  const lastFile = `${SCENE_LOG_PREFIX}${generateJstDatePart(new Date(until - 1))}.jsonl`;
  for (const name of (await listSceneFiles(logsDir)).sort()) {
    if (!name.startsWith(SCENE_LOG_PREFIX) || !name.endsWith(".jsonl") || name < firstFile || name > lastFile) continue;
    for await (const row of readSceneJsonLines(join(logsDir, name))) {
      const { ts, kind, emittedSceneIds, alreadyEmittedSceneIds, sessionId, transcriptPath } = row;
      if (typeof ts !== "string" || (kind !== "prompt" && kind !== "delegation")) continue;
      const at = Date.parse(ts);
      if (!Number.isFinite(at) || at < since || at >= until) continue;
      const selection: SceneLogRow = {
        at, kind, emittedSceneIds: readSceneIds(emittedSceneIds), alreadyEmittedSceneIds: readSceneIds(alreadyEmittedSceneIds),
      };
      if (typeof sessionId === "string" && sessionId.length > 0) selection.sessionId = sessionId;
      if (typeof transcriptPath === "string" && transcriptPath.length > 0) selection.transcriptPath = transcriptPath;
      yield selection;
    }
  }
}
