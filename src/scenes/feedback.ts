import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { isAutomatedPrompt } from "../corrections/events.js";
import { generateJstDatePart, generateJstTimestamp } from "../utils/operation-logger.js";
import { redactSensitive } from "../utils/redact-sensitive-data.js";
import { readSceneJsonLines, sceneRecord, SCENE_FEEDBACK_DIRECTORY, writeSceneJson } from "./files.js";
import { judgeScenes, readApiKey, readSceneThreshold } from "./judge.js";
import { readSceneSelections } from "./log.js";
import { DAY_MS, startOfJstDay } from "./period.js";
import { appendRegressionCases, type SceneRegressionCase } from "./regression.js";
import { MAX_SCENE_TEXT_CHARACTERS } from "./select.js";
import { loadScenes, type Scene } from "./store.js";

const MAX_REGRESSION_PROMPT_CHARACTERS = 700;
const FEEDBACK_JUDGE_TIMEOUT_MS = 3000;

export type SceneFeedbackKind = "not_shown" | "shown_not_followed" | "no_scene" | "unjudged";

interface SceneFeedbackCorrection {
  at: string;
  sessionId: string;
  sceneId: string | null;
  kind: SceneFeedbackKind;
  probability: number | null;
  rule: string;
  scene: string;
}

interface TranscriptCorrection {
  at: string;
  promptTime: number;
  rule: string;
  scene: string;
  state: string;
  regressionPrompt?: string;
}

interface TranscriptPrompt {
  time: number;
  text: string;
}

interface FeedbackSession {
  transcript?: { path: string; at: number };
  firstEmission: Map<string, number>;
  inPeriod: boolean;
}

interface SceneFeedbackResult {
  period: { since: string; until: string };
  sessionsSeen: number;
  unreadableSessions: number;
  corrections: SceneFeedbackCorrection[];
  counts: Record<SceneFeedbackKind, number>;
  regressionCasesAdded: number;
  regressionAppendSkipped: number;
}

function toolText(value: unknown): string {
  if (typeof value === "string" && value.trim()) return value;
  return "";
}

function readHumanPrompt(row: Record<string, unknown>): string {
  if (row.isSidechain === true || row.isMeta === true || row.promptSource === "system") return "";
  if (row.isCompactSummary === true || row.isVisibleInTranscriptOnly === true) return "";
  let content: unknown;
  const origin = sceneRecord(row.origin)?.kind;
  if (row.type === "user") {
    const message = sceneRecord(row.message);
    if (message?.isMeta === true || (origin !== undefined && origin !== "human")) return "";
    content = message?.content;
  } else if (row.type === "attachment") {
    const attachment = sceneRecord(row.attachment);
    if (attachment?.type !== "queued_command" || attachment.commandMode !== "prompt") return "";
    if (origin !== "human" && sceneRecord(attachment.origin)?.kind !== "human") return "";
    content = attachment.prompt;
  }
  let text = toolText(content);
  if (Array.isArray(content)) {
    text = content.flatMap((value) => {
      const part = sceneRecord(value);
      if (part?.type !== "text" || typeof part.text !== "string") return [];
      if (/^<ide_(?:opened_file|selection)>/u.test(part.text.trimStart())) return [];
      return [part.text];
    }).join("\n");
  }
  const trimmedText = text.trim();
  if (!trimmedText || /^(?:\[Request interrupted|<command-name>|<local-command-(?:stdout|caveat)>)/u.test(trimmedText) ||
    isAutomatedPrompt(text)) return "";
  return text;
}

function precedingPrompts(prompts: readonly TranscriptPrompt[], time: number): TranscriptPrompt[] {
  const preceding: TranscriptPrompt[] = [];
  for (let index = prompts.length - 1; index >= 0; index -= 1) {
    if (prompts[index].time > time) continue;
    preceding.push(prompts[index]);
    if (preceding.length === 2) break;
  }
  return preceding;
}

async function readTranscriptCorrections(
  path: string, since: number, until: number, judgeKey: string | undefined,
): Promise<TranscriptCorrection[]> {
  const corrections: TranscriptCorrection[] = [];
  const prompts: TranscriptPrompt[] = [];
  const seenToolIds = new Set<string>();
  let lastPromptText = "";
  for await (const entry of readSceneJsonLines(path)) {
    const at = entry.timestamp;
    if (typeof at !== "string") continue;
    const time = Date.parse(at);
    if (!Number.isFinite(time) || time >= until) continue;
    const text = readHumanPrompt(entry);
    if (text && text !== lastPromptText) {
      if (prompts.length === 2) prompts.shift();
      prompts.push({ time, text });
      lastPromptText = text;
    }
    if ((entry.type === "assistant" || entry.type === "tool_use") && entry.isSidechain !== true && entry.isMeta !== true) {
      lastPromptText = "";
    }
    if (time < since) continue;
    let content = sceneRecord(entry.message)?.content;
    if (entry.type === "tool_use") content = [entry];
    if (!Array.isArray(content)) continue;
    for (const value of content) {
      const block = sceneRecord(value);
      if (typeof block?.name !== "string") continue;
      // corrections/explicit.ts の transcriptHasExplicitRecord と同じ見分け方。
      // 夜のジョブから memories を書き換えるモジュールを読み込まないよう、ここに持つ。
      if (block.type !== "tool_use" || !/correction_(record|recur)$/u.test(block.name)) continue;
      if (typeof block.id === "string" && block.id.length > 0) {
        if (seenToolIds.has(block.id)) continue;
        seenToolIds.add(block.id);
      }
      const input = sceneRecord(block.input);
      let rule: string;
      let scene = "";
      if (block.name.endsWith("correction_recur")) {
        rule = toolText(input?.query);
      } else {
        rule = toolText(input?.rule);
        scene = toolText(input?.scene);
      }
      const [currentPrompt, previousPromptEntry] = precedingPrompts(prompts, time);
      let promptTime = time;
      if (currentPrompt) promptTime = currentPrompt.time;
      const previousPrompt = previousPromptEntry?.text;
      const quote = toolText(input?.quote);
      const privateTexts = [quote, currentPrompt?.text, previousPrompt, judgeKey]
        .filter((value): value is string => typeof value === "string" && value.length > 0)
        .sort((left, right) => right.length - left.length);
      let regressionPrompt: string | undefined;
      if (previousPrompt && previousPrompt.length <= 2 * MAX_REGRESSION_PROMPT_CHARACTERS &&
        Array.from(previousPrompt).length <= MAX_REGRESSION_PROMPT_CHARACTERS) {
        regressionPrompt = previousPrompt;
      }
      corrections.push({
        at, promptTime, rule: feedbackText(rule, privateTexts), scene: feedbackText(scene, privateTexts),
        state: correctionState(quote, rule, scene, judgeKey), regressionPrompt,
      });
    }
  }
  return corrections;
}

function correctionState(quote: string, rule: string, scene: string, judgeKey: string | undefined): string {
  const lines: string[] = [];
  if (quote) lines.push(`オーナーの指摘: ${quote}`);
  if (rule) lines.push(`次回の行動: ${rule}`);
  if (scene) lines.push(`場面: ${scene}`);
  const privateTexts: string[] = [];
  if (judgeKey) privateTexts.push(judgeKey);
  const characters: string[] = [];
  for (const character of feedbackText(lines.join("\n"), privateTexts)) {
    if (characters.length === MAX_SCENE_TEXT_CHARACTERS) break;
    characters.push(character);
  }
  return characters.join("");
}

function feedbackText(text: string, privateTexts: readonly string[]): string {
  for (const privateText of privateTexts) {
    text = text.replaceAll(privateText, "[REDACTED]");
  }
  return redactSensitive(text);
}

function judgeFeedbackCorrection(state: string, scenes: readonly Scene[]): ReturnType<typeof judgeScenes> {
  return judgeScenes(state, scenes, { deadlineAt: Date.now() + FEEDBACK_JUDGE_TIMEOUT_MS, timeoutMs: FEEDBACK_JUDGE_TIMEOUT_MS });
}

async function classifyCorrection(
  correction: TranscriptCorrection, sessionId: string, firstEmission: ReadonlyMap<string, number>,
  scenes: readonly Scene[], threshold: number,
): Promise<SceneFeedbackCorrection> {
  const { at, promptTime, rule, scene, state } = correction;
  const result: SceneFeedbackCorrection = { at, sessionId, sceneId: null, kind: "no_scene", probability: null, rule, scene };
  if (scenes.length === 0) return result;
  const probabilities = await judgeFeedbackCorrection(state, scenes);
  if (probabilities === null) {
    result.kind = "unjudged";
    return result;
  }
  for (const [sceneId, probability] of probabilities) {
    if (probability < threshold || (result.probability !== null && probability <= result.probability)) continue;
    result.sceneId = sceneId;
    result.probability = probability;
  }
  if (result.sceneId !== null) {
    const shownAt = firstEmission.get(result.sceneId);
    if (shownAt !== undefined && shownAt < promptTime) {
      result.kind = "shown_not_followed";
    } else {
      result.kind = "not_shown";
    }
  }
  return result;
}

async function collectFeedbackSessions(
  memoryPath: string, since: number, until: number, periodSince: number,
): Promise<Map<string, FeedbackSession>> {
  const sessions = new Map<string, FeedbackSession>();
  for await (const row of readSceneSelections(memoryPath, since, until)) {
    if (row.kind !== "prompt" || row.sessionId === undefined) continue;
    let state = sessions.get(row.sessionId);
    if (!state) {
      state = { firstEmission: new Map(), inPeriod: false };
      sessions.set(row.sessionId, state);
    }
    if (row.at >= periodSince) state.inPeriod = true;
    if (row.transcriptPath && (!state.transcript || row.at >= state.transcript.at)) {
      state.transcript = { path: row.transcriptPath, at: row.at };
    }
    for (const id of [...row.emittedSceneIds, ...row.alreadyEmittedSceneIds]) {
      const firstEmissionAt = state.firstEmission.get(id);
      if (firstEmissionAt === undefined || row.at < firstEmissionAt) state.firstEmission.set(id, row.at);
    }
  }
  return sessions;
}

export async function runSceneFeedback(memoryPath: string, days: number, dryRun: boolean, now: Date): Promise<SceneFeedbackResult> {
  const until = startOfJstDay(now);
  const since = until - days * DAY_MS;
  const period = { since: generateJstTimestamp(new Date(since)), until: generateJstTimestamp(new Date(until)) };
  const sessions = await collectFeedbackSessions(memoryPath, since - DAY_MS, until, since);
  const scenes = (await loadScenes(memoryPath)).filter(({ enabled }) => enabled);
  const threshold = readSceneThreshold();
  let judgeKey: string | undefined;
  if (sessions.size > 0) judgeKey = await readApiKey(AbortSignal.timeout(FEEDBACK_JUDGE_TIMEOUT_MS)).catch(() => undefined);
  const result: SceneFeedbackResult = {
    period, sessionsSeen: 0, unreadableSessions: 0, corrections: [],
    counts: { not_shown: 0, shown_not_followed: 0, no_scene: 0, unjudged: 0 }, regressionCasesAdded: 0, regressionAppendSkipped: 0,
  };
  const candidates: SceneRegressionCase[] = [];
  const addedAt = now.toISOString();
  for (const [sessionId, { transcript, firstEmission, inPeriod }] of sessions) {
    // 前の日だけにログがあるセッションは、場面を出した時刻を知るためだけに読む。件数には入れない。
    if (inPeriod) result.sessionsSeen += 1;
    if (!transcript) {
      if (inPeriod) result.unreadableSessions += 1;
      continue;
    }
    let corrections: TranscriptCorrection[];
    try {
      corrections = await readTranscriptCorrections(transcript.path, since, until, judgeKey);
    } catch {
      if (inPeriod) result.unreadableSessions += 1;
      continue;
    }
    if (!inPeriod && corrections.length > 0) result.sessionsSeen += 1;
    for (const correction of corrections) {
      const feedback = await classifyCorrection(correction, sessionId, firstEmission, scenes, threshold);
      result.corrections.push(feedback);
      result.counts[feedback.kind] += 1;
      const text = correction.regressionPrompt;
      if (!dryRun && feedback.kind === "not_shown" && feedback.sceneId !== null && text) {
        candidates.push({ text, expect: [feedback.sceneId], source: "auto", addedAt, note: "not_shown" });
      }
    }
  }
  if (!dryRun) {
    const directory = join(memoryPath, SCENE_FEEDBACK_DIRECTORY);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, `${generateJstDatePart(now)}.json`);
    await writeSceneJson(path, result);
    Object.assign(result, await appendRegressionCases(memoryPath, candidates));
    if (result.regressionCasesAdded > 0 || result.regressionAppendSkipped > 0) await writeSceneJson(path, result);
  }
  return result;
}
