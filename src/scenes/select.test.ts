import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderScenes } from "./render.js";
import { selectScenes } from "./select.js";

describe("selectScenes", () => {
  let memoryPath: string;

  beforeEach(() => {
    mkdirSync(".tmp", { recursive: true });
    memoryPath = mkdtempSync(join(".tmp", "scene-select-"));
    vi.stubEnv("WASURENAGUSA_SCENES_PATH", "");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE", "jev");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_URL", "");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_API_KEY", randomUUID());
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_TIMEOUT_MS", "");
    vi.stubEnv("WASURENAGUSA_SCENE_THRESHOLD", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    rmSync(memoryPath, { recursive: true, force: true });
  });

  function writeScenes(ids: string[], enabled: boolean = true): void {
    const scenes = ids.map((id) => ({ id, title: `場面${id}`, applies: "デプロイ作業", keywords: ["GCloud"], notes: [`注意${id}`], enabled }));
    writeFileSync(join(memoryPath, "scenes.json"), JSON.stringify({ version: 1, scenes }));
  }

  it("語が含まれても確率を優先し、0.55以上の場面だけを確率順に出す", async () => {
    writeScenes(["b", "c", "a", "missing"]);
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(
      '{"model":"jev-latest","answers":{"a":{"noul":0.9},"b":{"noul":0.56},"c":{"noul":0.54}}}',
    ));
    const result = await selectScenes({ memoryPath, text: "gcloud", kind: "prompt", deadlineAt: Infinity, fetchFn });

    expect(result.route).toBe("judge");
    expect(result.askedSceneCount).toBe(4);
    expect(result.assessments).toEqual([
      { id: "b", probability: 0.56 }, { id: "c", probability: 0.54 }, { id: "a", probability: 0.9 }, { id: "missing", probability: null },
    ]);
    expect(renderScenes(result.selected, [])).toEqual({
      text: "場面の注意（今回関係）\n[場面a]\n- 注意a\n[場面b]\n- 注意b",
      emittedSceneIds: ["a", "b"],
    });
  });

  it("依頼文をUnicodeの先頭4000文字に切り、しきい値を含め上位5場面を選ぶ", async () => {
    writeScenes(["g", "f", "e", "d", "c", "b", "a"]);
    vi.stubEnv("WASURENAGUSA_SCENE_THRESHOLD", "0.59");
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      model: "jev-latest", answers: {
        a: { noul: 1 }, b: { noul: 0.96 }, c: { noul: 0.81 }, d: { noul: 0.6 },
        e: { noul: 0.59 }, f: { noul: 0.59 }, g: { noul: 0.58 },
      },
    })));
    const first4000 = "🧪".repeat(4000);
    const result = await selectScenes({ memoryPath, text: `${first4000}末尾`, kind: "delegation", deadlineAt: Infinity, fetchFn });

    expect(JSON.parse(String(fetchFn.mock.calls[0][1]?.body)).state).toBe(`AI がサブに出す依頼文: ${first4000}`);
    expect(result.selected.map(({ id }) => id)).toEqual(["a", "b", "c", "d", "f"]);
  });

  it.each(["off", "HTTP 401", "HTTP 500", "invalid JSON"])("%sなら大文字小文字を区別せずファイル順の5場面を選ぶ", async (reason) => {
    writeScenes(["g", "f", "e", "d", "c", "b", "a"]);
    if (reason === "off") vi.stubEnv("WASURENAGUSA_SCENE_JUDGE", "off");
    const status = reason.startsWith("HTTP") ? Number(reason.slice(5)) : 200;
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response("{", { status }));
    const result = await selectScenes({ memoryPath, text: `${"長".repeat(4000)} x-GCLOUD-y`, kind: "prompt", deadlineAt: Infinity, fetchFn });

    expect(result.route).toBe("fallback");
    expect(result.askedSceneCount).toBe(reason === "off" ? 0 : 7);
    expect(result.assessments).toHaveLength(7);
    expect(result.assessments.every((assessment) => "keywordMatch" in assessment && assessment.keywordMatch)).toBe(true);
    expect(result.selected.map(({ id }) => id)).toEqual(["g", "f", "e", "d", "c"]);
    expect(fetchFn).toHaveBeenCalledTimes(reason === "off" ? 0 : 1);
  });

  it("判定役が返答しなくても、1200msで語の照合結果を出す", async () => {
    writeScenes(["a"]);
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_TIMEOUT_MS", "1200");
    vi.useFakeTimers();
    let notifyRequest: () => void;
    const requestStarted = new Promise<void>((resolve) => { notifyRequest = resolve; });
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(() => {
      notifyRequest();
      return new Promise(() => {});
    });
    const selection = selectScenes({ memoryPath, text: "gcloud", kind: "prompt", deadlineAt: Infinity, fetchFn });
    await requestStarted;
    await vi.advanceTimersByTimeAsync(1200);

    const result = await selection;
    expect(result).toMatchObject({ route: "fallback", durationMs: 1200, askedSceneCount: 1 });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(renderScenes(result.selected, []).emittedSceneIds).toEqual(["a"]);
  });

  it.each(['{"answers":{}}', '{"answers":{"a":{"noul":"0.9"},"b":{"noul":"0.1"}}}'])(
    "使える判定がないときは語の照合に戻る（%s）",
    async (body) => {
      writeScenes(["a", "b"]);
      const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(body));
      const result = await selectScenes({ memoryPath, text: "gcloud", kind: "prompt", deadlineAt: Infinity, fetchFn });
      expect(result).toMatchObject({
        route: "fallback",
        askedSceneCount: 2,
        assessments: [{ id: "a", keywordMatch: true }, { id: "b", keywordMatch: true }],
      });
      expect(result.selected.map(({ id }) => id)).toEqual(["a", "b"]);
    },
  );

  it("出力済みの場面を除いてから出せる場面を5件まで選ぶ", async () => {
    writeScenes(["a", "b", "c", "d", "e", "f"]);
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE", "off");
    const result = await selectScenes({ memoryPath, text: "gcloud", kind: "prompt", deadlineAt: Infinity, excludedSceneIds: new Set(["a"]) });
    expect(result.selected.map(({ id }) => id)).toEqual(["b", "c", "d", "e", "f"]);
  });

  it("発言では未出力の場面だけを判定役に聞く", async () => {
    writeScenes(["a", "b", "c"]);
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(
      '{"answers":{"a":{"noul":1},"b":{"noul":0.9},"c":{"noul":0.1}}}',
    ));
    const result = await selectScenes({
      memoryPath, text: "gcloud", kind: "prompt", deadlineAt: Infinity, fetchFn, excludedSceneIds: new Set(["a"]),
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(Object.keys(JSON.parse(String(fetchFn.mock.calls[0][1]?.body)).questions)).toEqual(["b", "c"]);
    expect(result.askedSceneCount).toBe(2);
    expect(result.selected.map(({ id }) => id)).toEqual(["b"]);
  });

  it("発言ですべての場面が出力済みなら判定役を呼ばない", async () => {
    writeScenes(["a", "b"]);
    const fetchFn = vi.fn<typeof fetch>();
    const result = await selectScenes({
      memoryPath, text: "gcloud", kind: "prompt", deadlineAt: Infinity, fetchFn, excludedSceneIds: new Set(["a", "b"]),
    });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(result).toMatchObject({ route: "none", askedSceneCount: 0, assessments: [], selected: [] });
  });

  it.each(["empty", "disabled", "broken"])("場面が%sなら判定役を呼ばず、空の出力にする", async (source) => {
    if (source === "empty") writeScenes([]);
    if (source === "disabled") writeScenes(["a"], false);
    if (source === "broken") writeFileSync(join(memoryPath, "scenes.json"), "{");
    const fetchFn = vi.fn<typeof fetch>();
    const result = await selectScenes({ memoryPath, text: "gcloud", kind: "prompt", deadlineAt: Infinity, fetchFn });

    expect(fetchFn).not.toHaveBeenCalled();
    expect(result).toMatchObject({ route: "none", askedSceneCount: 0, selected: [] });
    expect(renderScenes(result.selected, []).text).toBe("");
  });
});
