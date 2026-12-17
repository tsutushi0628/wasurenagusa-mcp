import { judgeScenes, readSceneThreshold } from "./judge.js";
import { loadScenes, type Scene } from "./store.js";

export const MAX_SCENE_TEXT_CHARACTERS = 4000;
const MAX_SELECTED_SCENES = 5;
const SCENE_STATE_PREFIXES = {
  prompt: "オーナーの発言: ",
  delegation: "AI がサブに出す依頼文: ",
};

export type SceneKind = keyof typeof SCENE_STATE_PREFIXES;
type SceneAssessment = { id: string; probability: number | null } | { id: string; keywordMatch: boolean };

interface SelectScenesInput {
  memoryPath: string;
  text: string;
  kind: SceneKind;
  deadlineAt: number;
  minimumJudgeTimeoutMs?: number;
  fetchFn?: typeof fetch;
  excludedSceneIds?: ReadonlySet<string>;
}

export interface SceneSelection {
  route: "judge" | "fallback" | "none";
  durationMs: number;
  askedSceneCount: number;
  assessments: SceneAssessment[];
  selected: Scene[];
}

function buildSceneState(text: string, kind: SceneKind): string {
  let state = SCENE_STATE_PREFIXES[kind];
  let characterCount = 0;
  for (const character of text) {
    if (characterCount === MAX_SCENE_TEXT_CHARACTERS) break;
    state += character;
    characterCount += 1;
  }
  return state;
}

export async function selectScenes({
  memoryPath, text, kind, deadlineAt, minimumJudgeTimeoutMs, fetchFn, excludedSceneIds,
}: SelectScenesInput): Promise<SceneSelection> {
  const startedAt = Date.now();
  let scenes: Scene[] = [];
  if (text.trim()) {
    scenes = (await loadScenes(memoryPath)).filter(({ enabled, id }) => enabled && !excludedSceneIds?.has(id));
  }
  if (scenes.length === 0) {
    return { route: "none", durationMs: Date.now() - startedAt, askedSceneCount: 0, assessments: [], selected: [] };
  }
  let askedSceneCount = 0;
  const probabilities = await judgeScenes(buildSceneState(text, kind), scenes, {
    deadlineAt,
    minimumTimeoutMs: minimumJudgeTimeoutMs,
    fetchFn,
    onRequest: () => { askedSceneCount = scenes.length; },
  });

  let route: SceneSelection["route"];
  let assessments: SceneAssessment[];
  let matches: Scene[];
  if (probabilities === null) {
    route = "fallback";
    const normalizedText = text.toLowerCase();
    const results = scenes.map((scene) => ({ scene, keywordMatch: scene.keywords.some((keyword) => normalizedText.includes(keyword.toLowerCase())) }));
    assessments = results.map(({ scene, keywordMatch }) => ({ id: scene.id, keywordMatch }));
    matches = results.filter(({ keywordMatch }) => keywordMatch).map(({ scene }) => scene);
  } else {
    route = "judge";
    const threshold = readSceneThreshold();
    const results = scenes.map((scene) => ({ scene, probability: probabilities.get(scene.id) }));
    assessments = results.map(({ scene, probability = null }) => ({ id: scene.id, probability }));
    matches = results.flatMap(({ scene, probability }) => {
      if (probability === undefined || probability < threshold) return [];
      return [{ scene, probability }];
    }).sort((left, right) => right.probability - left.probability).map(({ scene }) => scene);
  }
  const selected = matches.slice(0, MAX_SELECTED_SCENES);
  return { route, durationMs: Date.now() - startedAt, askedSceneCount, assessments, selected };
}
