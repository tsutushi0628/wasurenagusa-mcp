import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as files from "./files.js";
import { appendRegressionCases, loadRegressionCases, scoreRegressionCases, type SceneRegressionCase } from "./regression.js";
import { recordEmittedScenes } from "./session.js";

const addedAt = "2026-12-18T06:30:00+09:00";
const regressionCase: SceneRegressionCase = { text: "架空の依頼", expect: ["x"], source: "manual", addedAt, note: "手作業" };

describe("scenes-regression.json", () => {
  let memoryPath: string;
  let tablePath: string;

  beforeEach(() => {
    mkdirSync(".tmp", { recursive: true });
    memoryPath = mkdtempSync(join(".tmp", "scene-regression-"));
    tablePath = join(memoryPath, "scenes-regression.json");
    vi.stubEnv("WASURENAGUSA_SCENES_PATH", "");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE", "jev");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_URL", "");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_API_KEY", "synthetic-judge-key");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_TIMEOUT_MS", "");
    vi.stubEnv("WASURENAGUSA_SCENE_THRESHOLD", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(memoryPath, { recursive: true, force: true });
  });

  it("欠損・壊れたJSON・異なる版・壊れたcaseを0件として読む", async () => {
    expect(await loadRegressionCases(memoryPath)).toEqual([]);
    for (const data of ["{", JSON.stringify({ version: 2, cases: [regressionCase] }),
      JSON.stringify({ version: 1, cases: [regressionCase, { text: 1 }] })]) {
      writeFileSync(tablePath, data);
      expect(await loadRegressionCases(memoryPath)).toEqual([]);
    }
  });

  it("採点ではnoteがnullのcaseだけを飛ばして正しい100件を使う", async () => {
    const cases = Array.from({ length: 100 }, (_, index) => ({ ...regressionCase, text: `架空の依頼 ${index}` }));
    writeFileSync(tablePath, JSON.stringify({ version: 1, cases: [
      ...cases.slice(0, 50), { ...regressionCase, note: null }, ...cases.slice(50),
    ] }));
    writeFileSync(join(memoryPath, "scenes.json"), JSON.stringify({ version: 1, scenes: [
      { id: "x", title: "場面", applies: "架空の依頼", notes: ["設定を確認する"] },
    ] }));
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ answers: { x: { noul: 0.9 } } }));
    vi.stubGlobal("fetch", fetchFn);

    expect(await scoreRegressionCases(memoryPath)).toEqual({ correct: 100, missed: 0, extra: 0, skipped: 0, mismatches: [] });
    expect(fetchFn.mock.calls.map(([, options]) => JSON.parse(String(options?.body)).state)).toEqual(
      cases.map(({ text }) => `オーナーの発言: ${text}`),
    );
  });

  it("発言を順に判定して場面ごとの差を数え、語の照合に戻ったcaseを除く", async () => {
    const scenes = ["x", "y", "z"].map((id) => ({
      id, title: id, applies: `場面 ${id}`, notes: [`注意 ${id}`], keywords: ["gcloud"],
    }));
    writeFileSync(join(memoryPath, "scenes.json"), JSON.stringify({ version: 1, scenes }));
    writeFileSync(tablePath, JSON.stringify({ version: 1, cases: [
      { ...regressionCase, expect: ["x", "y", "y"] },
      { ...regressionCase, text: "次の架空の依頼", expect: ["x"] },
      { ...regressionCase, text: "gcloud", expect: ["z"] },
    ] }));
    await recordEmittedScenes(memoryPath, "scoring-session", ["x"]);

    let pending = 0;
    let concurrentRequests = 0;
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (_url, options) => {
      pending += 1;
      concurrentRequests = Math.max(concurrentRequests, pending);
      const { state } = JSON.parse(String(options?.body));
      const answers = { x: { noul: 0.9 }, y: { noul: 0.2 }, z: { noul: state.includes("次の") ? 0.1 : 0.8 } };
      await Promise.resolve();
      pending -= 1;
      if (state.endsWith("gcloud")) return new Response("unavailable", { status: 503 });
      return Response.json({ model: "jev-latest", answers });
    });
    vi.stubGlobal("fetch", fetchFn);

    expect(await scoreRegressionCases(memoryPath)).toEqual({
      correct: 2, missed: 1, extra: 1, skipped: 1,
      mismatches: [{ caseNumber: 1, missed: ["y"], extra: ["z"] }],
    });
    expect(concurrentRequests).toBe(1);
    expect(fetchFn.mock.calls.map(([, options]) => JSON.parse(String(options?.body)).state)).toEqual([
      "オーナーの発言: 架空の依頼", "オーナーの発言: 次の架空の依頼", "オーナーの発言: gcloud",
    ]);
  });

  it("同じ発言を繰り返し足しても各本文の最初のcaseだけが残る", async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.string({ minLength: 1, maxLength: 20 }), { maxLength: 12 }), async (texts) => {
      writeFileSync(tablePath, JSON.stringify({ version: 1, cases: [regressionCase] }));
      const candidates = [...texts, regressionCase.text].map((text, index): SceneRegressionCase => ({
        text, expect: [String(index)], source: "auto", addedAt, note: "not_shown",
      }));
      const distinctTexts = [...new Set([regressionCase.text, ...texts])];
      expect((await appendRegressionCases(memoryPath, candidates)).regressionCasesAdded).toBe(distinctTexts.length - 1);
      expect((await appendRegressionCases(memoryPath, candidates)).regressionCasesAdded).toBe(0);
      const saved = await loadRegressionCases(memoryPath);
      expect(saved.map(({ text }) => text)).toEqual(distinctTexts);
      expect(saved[0]).toEqual(regressionCase);
      for (const entry of saved.slice(1)) expect(entry.expect).toEqual([String(texts.indexOf(entry.text))]);
    }), { numRuns: 50 });
  });

  it("ロックに作成時刻を書き、同時の追記を飛ばして手作業のcaseを保つ", async () => {
    writeFileSync(tablePath, JSON.stringify({ version: 1, cases: [regressionCase] }));
    const initial = { ...regressionCase, text: "先に追加する発言", source: "auto" } as const;
    const concurrent = { ...initial, text: "並行して追加する発言" };
    const startedAt = Date.now();
    const writeJson = files.writeSceneJson;
    const writeSpy = vi.spyOn(files, "writeSceneJson").mockImplementationOnce(async (path, data) => {
      const createdAt = Date.parse(readFileSync(`${tablePath}.lock`, "utf8").trim());
      expect(createdAt).toBeGreaterThanOrEqual(startedAt);
      expect(createdAt).toBeLessThanOrEqual(Date.now());
      expect(await appendRegressionCases(memoryPath, [concurrent])).toEqual({ regressionCasesAdded: 0, regressionAppendSkipped: 1 });
      await writeJson(path, data);
    });

    try {
      expect(await appendRegressionCases(memoryPath, [initial])).toEqual({ regressionCasesAdded: 1, regressionAppendSkipped: 0 });
      expect(await loadRegressionCases(memoryPath)).toEqual([regressionCase, initial]);
    } finally {
      writeSpy.mockRestore();
    }
  });
});
