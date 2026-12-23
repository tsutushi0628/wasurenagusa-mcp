import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { judgeScenes, readSceneThreshold } from "./judge.js";
import type { Scene } from "./store.js";

const scenes: Scene[] = [
  { id: "a", title: "対象A", applies: "当たる場面の文", notApplies: "当たらない場面の文", keywords: [], notes: ["注意1行"], enabled: true },
  { id: "b", title: "対象B", applies: "確認するとき", keywords: [], notes: ["結果を照合"], enabled: true },
  { id: "c", title: "対象C", applies: "保存するとき", keywords: [], notes: ["保存先を確認"], enabled: true },
  { id: "d", title: "対象D", applies: "終了するとき", keywords: [], notes: ["結果を記録"], enabled: true },
];
const state = "オーナーの発言: この文は標準出力に載せない";

describe("judgeScenes", () => {
  let key: string;

  beforeEach(() => {
    key = randomUUID();
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE", "jev");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_URL", "");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_MODEL", "");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_API_KEY", key);
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_API_KEY_FILE", "");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_TIMEOUT_MS", "");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("全場面を1回のPOSTで送り、範囲内の数値だけを返す", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(
      '{"model":"jev-latest","answers":{"a":{"noul":0.9},"b":{"noul":"0.9"},"c":{"noul":1.5},"d":{"noul":1e999},"unknown":{"noul":1}}}',
    ));

    expect(await judgeScenes(state, scenes, { deadlineAt: Infinity, fetchFn })).toEqual(new Map([["a", 0.9]]));
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, options] = fetchFn.mock.calls[0];
    expect(url).toBe("https://api.typesafe.ai/v1/systemone");
    expect(options?.method).toBe("POST");
    expect(options?.headers).toEqual({ Authorization: `Bearer ${key}`, "Content-Type": "application/json" });
    expect(JSON.parse(String(options?.body))).toEqual({
      state,
      model: "jev-latest",
      questions: {
        a: { type: "noul", instructions: "いま頼まれている作業は、次の場面に当たるか（言葉が似ているだけなら当たらない）: 当たる場面の文",
          criteria: { true: "当たる場面の文", false: "当たらない場面の文" } },
        b: { type: "noul", instructions: "いま頼まれている作業は、次の場面に当たるか（言葉が似ているだけなら当たらない）: 確認するとき" },
        c: { type: "noul", instructions: "いま頼まれている作業は、次の場面に当たるか（言葉が似ているだけなら当たらない）: 保存するとき" },
        d: { type: "noul", instructions: "いま頼まれている作業は、次の場面に当たるか（言葉が似ているだけなら当たらない）: 終了するとき" },
      },
    });
  });

  it("有効な確率が1つあれば、NaNの確率だけを欠損として扱う", async () => {
    const response = new Response();
    vi.spyOn(response, "json").mockResolvedValue({ model: "jev-latest", answers: { a: { noul: NaN }, b: { noul: 0 } } });
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(response);
    expect(await judgeScenes(state, scenes, { deadlineAt: Infinity, fetchFn })).toEqual(new Map([["b", 0]]));
  });

  it.each([
    '{"answers":{}}',
    '{"answers":{"a":{"noul":"0.9"},"b":{"noul":1.5},"unknown":{"noul":1}}}',
  ])("聞いた場面に有効な確率がなければnullを返す（%s）", async (body) => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(body));
    expect(await judgeScenes(state, scenes, { deadlineAt: Infinity, fetchFn })).toBeNull();
  });

  it("指定されたURL・モデルで問い合わせる", async () => {
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_URL", "https://scene-judge.invalid/systemone");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_MODEL", "synthetic-model");
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response('{"model":"synthetic-model","answers":{}}'));
    await judgeScenes(state, scenes, { deadlineAt: Infinity, fetchFn });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, options] = fetchFn.mock.calls[0];
    expect(url).toBe("https://scene-judge.invalid/systemone");
    expect(JSON.parse(String(options?.body)).model).toBe("synthetic-model");
  });

  it.each([
    "http://example.com/systemone",
    "http://localhost.example.com/systemone",
    "ftp://127.0.0.1/systemone",
    "not a URL",
  ])("許可されていないURL %s では問い合わせない", async (url) => {
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_URL", url);
    const fetchFn = vi.fn<typeof fetch>();
    expect(await judgeScenes(state, scenes, { deadlineAt: Infinity, fetchFn })).toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each(["http://127.0.0.1:8765/systemone", "http://localhost:8765/systemone"])("手元のHTTP URL %s を許可する", async (url) => {
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_URL", url);
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response('{"answers":{"a":{"noul":1}}}'));
    expect(await judgeScenes(state, scenes, { deadlineAt: Infinity, fetchFn })).toEqual(new Map([["a", 1]]));
    expect(fetchFn).toHaveBeenCalledWith(url, expect.anything());
  });

  it.each([301, 401, 500, 200])("HTTP %iのエラーや壊れたJSONを再試行せず、外に出さない", async (status) => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(`${state}\n${key}`, { status }));

    expect(await judgeScenes(state, scenes, { deadlineAt: Infinity, fetchFn })).toBeNull();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(stderr).not.toHaveBeenCalled();
    expect(stdout).not.toHaveBeenCalled();
  });

  it("残り時間と設定の短い方で、応答本文の待機も打ち切る", async () => {
    vi.useFakeTimers();
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_TIMEOUT_MS", "1200");
    const response = new Response();
    vi.spyOn(response, "json").mockImplementation(() => new Promise(() => {}));
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(response);
    const startedAt = Date.now();
    const result = judgeScenes(state, scenes, { deadlineAt: startedAt + 180, minimumTimeoutMs: 150, fetchFn });
    await vi.advanceTimersByTimeAsync(179);
    expect(fetchFn.mock.calls[0][1]?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(Date.now() - startedAt).toBe(180);
    expect(await result).toBeNull();
    expect(fetchFn.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("待てる時間が150ms以下なら問い合わせない", async () => {
    const fetchFn = vi.fn<typeof fetch>();
    expect(await judgeScenes(state, scenes, { deadlineAt: Date.now() + 150, minimumTimeoutMs: 150, fetchFn })).toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each([["99", 1200], ["100", 100], ["3000", 3000], ["3001", 1200], ["NaN", 1200]] as const)(
    "設定 %s の待機を %i msで打ち切る",
    async (configuredMs, effectiveMs) => {
      vi.useFakeTimers();
      vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_TIMEOUT_MS", configuredMs);
      const fetchFn = vi.fn<typeof fetch>().mockImplementation(() => new Promise(() => {}));
      const result = judgeScenes(state, scenes, { deadlineAt: Infinity, fetchFn });
      await vi.advanceTimersByTimeAsync(effectiveMs - 1);
      const signal = fetchFn.mock.calls[0][1]?.signal;
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal?.aborted).toBe(true);
      expect(await result).toBeNull();
    },
  );

  it("鍵ファイルは環境変数の鍵が空のときだけ読み、空・欠損なら問い合わせない", async () => {
    mkdirSync(".tmp", { recursive: true });
    const memoryPath = mkdtempSync(join(".tmp", "scene-judge-"));
    try {
      const path = join(memoryPath, "key");
      const fileKey = randomUUID();
      const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => new Response('{"model":"jev-latest","answers":{}}'));
      vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_API_KEY_FILE", path);
      writeFileSync(path, `  ${fileKey}\n`);

      await judgeScenes(state, scenes, { deadlineAt: Infinity, fetchFn });
      expect(fetchFn.mock.calls[0][1]?.headers).toMatchObject({ Authorization: `Bearer ${key}` });
      vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_API_KEY", " ");
      await judgeScenes(state, scenes, { deadlineAt: Infinity, fetchFn });
      expect(fetchFn.mock.calls[1][1]?.headers).toMatchObject({ Authorization: `Bearer ${fileKey}` });

      fetchFn.mockClear();
      writeFileSync(path, "\n");
      expect(await judgeScenes(state, scenes, { deadlineAt: Infinity, fetchFn })).toBeNull();
      vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_API_KEY_FILE", join(memoryPath, "missing"));
      expect(await judgeScenes(state, scenes, { deadlineAt: Infinity, fetchFn })).toBeNull();
      expect(fetchFn).not.toHaveBeenCalled();
    } finally {
      rmSync(memoryPath, { recursive: true, force: true });
    }
  });

  it.each([undefined, "", "NaN", "-1", "1.01"])("しきい値が未設定か範囲外なら0.55を使う（%s）", (value) => {
    vi.stubEnv("WASURENAGUSA_SCENE_THRESHOLD", value);
    expect(readSceneThreshold()).toBe(0.55);
  });

  it.each([0, 1])("しきい値の境界 %i を有効とする", (value) => {
    vi.stubEnv("WASURENAGUSA_SCENE_THRESHOLD", String(value));
    expect(readSceneThreshold()).toBe(value);
  });
});
