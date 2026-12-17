import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { hashSessionId } from "../corrections/session-store.js";

function sceneSessionPath(memoryPath: string, sessionId: string): string {
  return join(memoryPath, "tmp", "scene-emitted", `${hashSessionId(sessionId)}.json`);
}

export async function readEmittedSceneIds(memoryPath: string, sessionId: string): Promise<Set<string>> {
  try {
    const ids: unknown = JSON.parse(await readFile(sceneSessionPath(memoryPath, sessionId), "utf8"));
    if (Array.isArray(ids) && ids.every((id) => typeof id === "string")) return new Set(ids);
  } catch {
    return new Set();
  }
  return new Set();
}

export async function recordEmittedScenes(memoryPath: string, sessionId: string, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  let temporaryPath: string | undefined;
  try {
    const path = sceneSessionPath(memoryPath, sessionId);
    const emitted = await readEmittedSceneIds(memoryPath, sessionId);
    for (const id of ids) emitted.add(id);
    await mkdir(dirname(path), { recursive: true });
    temporaryPath = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporaryPath, JSON.stringify([...emitted]), { encoding: "utf8", flag: "wx" });
    await rename(temporaryPath, path);
    temporaryPath = undefined;
  } catch {
    if (temporaryPath) await rm(temporaryPath, { force: true }).catch(() => {});
  }
}

export async function clearEmittedScenes(memoryPath: string, sessionId: string): Promise<void> {
  try {
    await rm(sceneSessionPath(memoryPath, sessionId), { force: true });
  } catch {
    return;
  }
}
