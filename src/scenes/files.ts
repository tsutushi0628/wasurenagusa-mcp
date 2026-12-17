import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, readFile, readdir, rename, rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import { TextDecoder } from "node:util";

export const SCENE_FEEDBACK_DIRECTORY = "scene-feedback";

export function sceneRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

export async function listSceneFiles(path: string): Promise<string[]> {
  try {
    return await readdir(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function readSceneJson(path: string, { strictUtf8 = false } = {}): Promise<unknown> {
  try {
    const bytes = await readFile(path);
    let text: string;
    if (strictUtf8) {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } else {
      text = bytes.toString("utf8");
    }
    return JSON.parse(text);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (error instanceof SyntaxError || code === "ERR_ENCODING_INVALID_ENCODED_DATA") return null;
    if (code === "ENOENT") return undefined;
    throw error;
  }
}

function parseSceneJsonLine(line: string): Record<string, unknown> | undefined {
  try {
    return sceneRecord(JSON.parse(line));
  } catch {
    return undefined;
  }
}

export async function* readSceneJsonLines(path: string): AsyncGenerator<Record<string, unknown>> {
  const input = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const row = parseSceneJsonLine(line);
      if (row) yield row;
    }
  } finally {
    lines.close();
    input.destroy();
  }
}

export async function writeSceneJson(path: string, data: unknown): Promise<void> {
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  const file = await open(temporaryPath, "wx", 0o600);
  try {
    try {
      await file.writeFile(`${JSON.stringify(data, null, 2)}\n`, "utf8");
    } finally {
      await file.close();
    }
    await rename(temporaryPath, path);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}
