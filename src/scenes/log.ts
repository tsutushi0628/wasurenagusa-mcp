import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { config } from "../config.js";
import { generateJstDatePart, generateJstTimestamp } from "../utils/operation-logger.js";
import type { SceneKind, SceneSelection } from "./select.js";

export async function logSceneSelection(
  memoryPath: string,
  kind: SceneKind,
  { route, durationMs, askedSceneCount }: Pick<SceneSelection, "route" | "durationMs" | "askedSceneCount">,
  emittedSceneIds: readonly string[],
): Promise<void> {
  try {
    const now = new Date();
    const logsDir = join(memoryPath, config.categoryFiles.log);
    const path = join(logsDir, `scene-judge-${generateJstDatePart(now)}.jsonl`);
    const entry = { ts: generateJstTimestamp(now), kind, route, durationMs, askedSceneCount, emittedSceneIds };
    await mkdir(logsDir, { recursive: true });
    await appendFile(path, `${JSON.stringify(entry)}\n`, "utf8");
  } catch {
    return;
  }
}
