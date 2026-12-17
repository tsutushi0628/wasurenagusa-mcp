import type { Scene } from "./store.js";

const SCENE_HEADER = "場面の注意（今回関係）";
const NOTE_BULLET = "- ";

export interface SceneRender {
  text: string;
  emittedSceneIds: string[];
}

function normalizeNote(line: string): string {
  return line.normalize("NFKC").trimStart().replace(/^- /u, "").trim();
}

export function renderScenes(scenes: readonly Scene[], existingLines: readonly string[]): SceneRender {
  const seen = new Set(existingLines.map(normalizeNote));
  const emittedSceneIds: string[] = [];
  const sections: string[] = [];
  for (const scene of scenes) {
    const notes: string[] = [];
    for (const note of scene.notes) {
      const normalized = normalizeNote(note);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      if (note.startsWith(NOTE_BULLET)) {
        notes.push(note);
      } else {
        notes.push(`${NOTE_BULLET}${note}`);
      }
    }
    if (notes.length === 0) continue;
    emittedSceneIds.push(scene.id);
    sections.push(`[${scene.title}]`, ...notes);
  }
  if (sections.length === 0) return { text: "", emittedSceneIds };
  return { text: [SCENE_HEADER, ...sections].join("\n"), emittedSceneIds };
}

export function appendSceneOutput(output: string, sceneText: string): string {
  if (!sceneText) return output;
  if (!output) return sceneText;
  return `${output}\n\n${sceneText}`;
}
