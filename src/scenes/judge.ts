import { readFile } from "node:fs/promises";
import type { Scene } from "./store.js";

const DEFAULT_JUDGE_URL = "https://api.typesafe.ai/v1/systemone";
const DEFAULT_JUDGE_MODEL = "jev-latest";
const DEFAULT_TIMEOUT_MS = 1200;
const DEFAULT_THRESHOLD = 0.55;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 3000;

interface JudgeOptions {
  deadlineAt: number;
  minimumTimeoutMs?: number;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  onRequest?: () => void;
}

function isProbability(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= 1;
}

export function readSceneThreshold(): number {
  const raw = process.env.WASURENAGUSA_SCENE_THRESHOLD?.trim();
  if (!raw) return DEFAULT_THRESHOLD;
  const threshold = Number(raw);
  if (!isProbability(threshold)) return DEFAULT_THRESHOLD;
  return threshold;
}

function readTimeout(): number {
  const timeout = Number(process.env.WASURENAGUSA_SCENE_JUDGE_TIMEOUT_MS);
  if (!Number.isSafeInteger(timeout) || timeout < MIN_TIMEOUT_MS || timeout > MAX_TIMEOUT_MS) return DEFAULT_TIMEOUT_MS;
  return timeout;
}

export async function readApiKey(signal = AbortSignal.timeout(readTimeout())): Promise<string> {
  const key = process.env.WASURENAGUSA_SCENE_JUDGE_API_KEY?.trim();
  if (key) return key;
  const keyFile = process.env.WASURENAGUSA_SCENE_JUDGE_API_KEY_FILE;
  if (!keyFile) return "";
  return (await readFile(keyFile, { encoding: "utf8", signal })).trim();
}

function parseProbabilities(payload: unknown, scenes: readonly Scene[]): Map<string, number> | null {
  const answers = (payload as { answers?: unknown } | null)?.answers;
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) return null;
  const probabilities = new Map<string, number>();
  for (const { id } of scenes) {
    if (!Object.hasOwn(answers, id)) continue;
    const answer = (answers as Record<string, { noul?: unknown } | null>)[id];
    if (isProbability(answer?.noul)) probabilities.set(id, answer.noul);
  }
  if (probabilities.size === 0) return null;
  return probabilities;
}

export async function judgeScenes(
  state: string,
  scenes: readonly Scene[],
  { deadlineAt, minimumTimeoutMs = 0, timeoutMs: timeoutLimitMs = readTimeout(), fetchFn = globalThis.fetch, onRequest }: JudgeOptions,
): Promise<Map<string, number> | null> {
  if (process.env.WASURENAGUSA_SCENE_JUDGE !== "jev" || scenes.length === 0 || typeof fetchFn !== "function") return null;
  const startedAt = Date.now();
  const timeoutMs = Math.min(timeoutLimitMs, deadlineAt - startedAt);
  if (timeoutMs <= minimumTimeoutMs) return null;
  const expiresAt = startedAt + timeoutMs;

  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, timeoutMs);
  });
  const request = async (): Promise<Map<string, number> | null> => {
    let url = process.env.WASURENAGUSA_SCENE_JUDGE_URL?.trim();
    if (!url) url = DEFAULT_JUDGE_URL;
    const { protocol, hostname } = new URL(url);
    const isLocalHttp = protocol === "http:" && (hostname === "127.0.0.1" || hostname === "localhost");
    if (protocol !== "https:" && !isLocalHttp) return null;
    const apiKey = await readApiKey(controller.signal);
    if (!apiKey || controller.signal.aborted) return null;
    const questions = Object.fromEntries(scenes.map(({ id, applies, notApplies }) => {
      const instructions = `いま頼まれている作業は、次の場面に当たるか（言葉が似ているだけなら当たらない）: ${applies}`;
      if (notApplies === undefined) return [id, { type: "noul", instructions }];
      return [id, { type: "noul", instructions, criteria: { true: applies, false: notApplies } }];
    }));
    let model = process.env.WASURENAGUSA_SCENE_JUDGE_MODEL?.trim();
    if (!model) model = DEFAULT_JUDGE_MODEL;
    const body = JSON.stringify({ state, model, questions });
    if (expiresAt - Date.now() <= minimumTimeoutMs) return null;
    onRequest?.();
    const response = await fetchFn(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body,
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const payload: unknown = await response.json();
    if (Date.now() >= expiresAt) return null;
    return parseProbabilities(payload, scenes);
  };
  try {
    return await Promise.race([request(), timeout]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
