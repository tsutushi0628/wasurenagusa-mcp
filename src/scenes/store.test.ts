import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { judgeScenes } from "./judge.js";
import { loadScenes } from "./store.js";

const scene = {
  id: "gcp-deploy",
  title: "GCP・デプロイ",
  applies: "当たる場面の文",
  not_applies: "当たらない場面の文",
  keywords: ["gcloud", "デプロイ"],
  notes: ["注意1行"],
  enabled: true,
};

describe("loadScenes", () => {
  let memoryPath: string;

  beforeEach(() => {
    mkdirSync(".tmp", { recursive: true });
    memoryPath = mkdtempSync(join(".tmp", "scene-store-"));
    vi.stubEnv("WASURENAGUSA_SCENES_PATH", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(memoryPath, { recursive: true, force: true });
  });

  it("有効な場面を順に読み、壊れた場面と後出の重複だけを除く", async () => {
    const bundleKey = `oc:v2:${"a".repeat(64)}`;
    writeFileSync(join(memoryPath, "scenes.json"), JSON.stringify({ version: 1, scenes: [
      { ...scene, notes: [] },
      { ...scene, covers: [bundleKey, 123, null, { bundleKey }] },
      { ...scene, title: "後出の場面" },
      { ...scene, id: "invalid-notes", notes: ["上の行\n下の行"] },
      { ...scene, id: "invalid-keywords", keywords: [""] },
      { ...scene, id: "invalid-enabled", enabled: "false" },
      { id: "minimal", title: "最小構成", applies: "確認するとき", notes: ["結果を照合"] },
      { ...scene, id: "disabled", enabled: false },
    ] }));

    expect(await loadScenes(memoryPath)).toEqual([
      { id: scene.id, title: scene.title, applies: scene.applies, notApplies: scene.not_applies,
        keywords: scene.keywords, notes: scene.notes, enabled: true, covers: [bundleKey] },
      { id: "minimal", title: "最小構成", applies: "確認するとき", notes: ["結果を照合"], keywords: [], enabled: true, covers: [] },
      expect.objectContaining({ id: "disabled", enabled: false }),
    ]);
  });

  it.each([
    undefined, "{", '{"version":2,"scenes":[]}', '{"version":1,"scenes":{}}',
  ])("保存ファイルが無いか読めないときは場面を空にする（%s）", async (contents) => {
    if (contents !== undefined) writeFileSync(join(memoryPath, "scenes.json"), contents);
    expect(await loadScenes(memoryPath)).toEqual([]);
  });

  it("環境変数で置き場を上書きする", async () => {
    const path = join(memoryPath, "override.json");
    vi.stubEnv("WASURENAGUSA_SCENES_PATH", path);
    writeFileSync(path, JSON.stringify({ version: 1, scenes: [scene] }));
    expect((await loadScenes(memoryPath)).map(({ id }) => id)).toEqual([scene.id]);
  });

  it("読み込んだcoversを判定役への質問に含めない", async () => {
    const bundleKey = `oc:v2:${"b".repeat(64)}`;
    writeFileSync(join(memoryPath, "scenes.json"), JSON.stringify({ version: 1, scenes: [{ ...scene, covers: [bundleKey] }] }));
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE", "jev");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_URL", "");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_API_KEY", "synthetic-judge-key");
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      answers: { [scene.id]: { noul: 1 } },
    })));

    const scenes = await loadScenes(memoryPath);
    expect(scenes[0]?.covers).toEqual([bundleKey]);
    expect(await judgeScenes("合成のデプロイ作業", scenes, { deadlineAt: Infinity, fetchFn })).toEqual(new Map([[scene.id, 1]]));
    const body = String(fetchFn.mock.calls[0][1]?.body);
    expect(body).not.toContain(bundleKey);
    expect(body).not.toContain("covers");
  });
});
