import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
    writeFileSync(join(memoryPath, "scenes.json"), JSON.stringify({ version: 1, scenes: [
      { ...scene, notes: [] },
      scene,
      { ...scene, title: "後出の場面" },
      { ...scene, id: "invalid-notes", notes: ["上の行\n下の行"] },
      { ...scene, id: "invalid-keywords", keywords: [""] },
      { ...scene, id: "invalid-enabled", enabled: "false" },
      { id: "minimal", title: "最小構成", applies: "確認するとき", notes: ["結果を照合"] },
      { ...scene, id: "disabled", enabled: false },
    ] }));

    expect(await loadScenes(memoryPath)).toEqual([
      { id: scene.id, title: scene.title, applies: scene.applies, notApplies: scene.not_applies,
        keywords: scene.keywords, notes: scene.notes, enabled: true },
      { id: "minimal", title: "最小構成", applies: "確認するとき", notes: ["結果を照合"], keywords: [], enabled: true },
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
});
