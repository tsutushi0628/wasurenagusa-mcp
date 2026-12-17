import { readFile } from "node:fs/promises";
import { join } from "node:path";

export interface Scene {
  id: string;
  title: string;
  applies: string;
  notApplies?: string;
  keywords: string[];
  notes: string[];
  enabled: boolean;
  covers?: string[];
}

function isNonBlankText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNonBlankLine(value: unknown): value is string {
  return isNonBlankText(value) && !/[\r\n\u2028\u2029]/u.test(value);
}

function parseScene(value: unknown): Scene | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { id, title, applies, not_applies: notApplies, keywords = [], notes, enabled = true, covers } = value as Record<string, unknown>;
  if (
    !isNonBlankLine(id) || !isNonBlankLine(title) || !isNonBlankText(applies) ||
    (notApplies !== undefined && typeof notApplies !== "string") ||
    !Array.isArray(keywords) || !keywords.every(isNonBlankText) ||
    !Array.isArray(notes) || notes.length === 0 || !notes.every(isNonBlankLine) ||
    typeof enabled !== "boolean"
  ) return undefined;
  let coveredBundles: string[] = [];
  if (Array.isArray(covers)) coveredBundles = covers.filter((key): key is string => typeof key === "string");
  return { id, title, applies, notApplies, keywords, notes, enabled, covers: coveredBundles };
}

/**
 * 卒業ジョブ用の読み込み。ファイルが無ければ空、読めない・形が違う・形の合わない場面が
 * 1件でもあれば undefined を返す（「場面が無い」と「読めない」を取り違えて卒業を取り消さないため）。
 */
export async function loadScenesStrict(memoryPath: string): Promise<Scene[] | undefined> {
  let path = process.env.WASURENAGUSA_SCENES_PATH;
  if (!path) path = join(memoryPath, "scenes.json");
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    return undefined;
  }
  try {
    const file = JSON.parse(text) as { version?: unknown; scenes?: unknown } | null;
    if (file?.version !== 1 || !Array.isArray(file.scenes)) return undefined;
    const scenes = new Map<string, Scene>();
    for (const value of file.scenes) {
      const scene = parseScene(value);
      if (!scene) return undefined;
      if (!scenes.has(scene.id)) scenes.set(scene.id, scene);
    }
    return [...scenes.values()];
  } catch {
    return undefined;
  }
}

export async function loadScenes(memoryPath: string): Promise<Scene[]> {
  try {
    let path = process.env.WASURENAGUSA_SCENES_PATH;
    if (!path) path = join(memoryPath, "scenes.json");
    const file = JSON.parse(await readFile(path, "utf8")) as { version?: unknown; scenes?: unknown } | null;
    if (file?.version !== 1 || !Array.isArray(file.scenes)) return [];
    const scenes = new Map<string, Scene>();
    for (const value of file.scenes) {
      const scene = parseScene(value);
      if (scene && !scenes.has(scene.id)) scenes.set(scene.id, scene);
    }
    return [...scenes.values()];
  } catch {
    return [];
  }
}
