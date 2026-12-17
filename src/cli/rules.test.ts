import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as configModule from "../config.js";
import { recordExplicitRule } from "../corrections/explicit.js";
import { renderScenes } from "../scenes/render.js";
import { initializeCorrectionSchema } from "../storage/correction-schema.js";
import { SQLiteStorage } from "../storage/sqlite.js";
import { main } from "./rules.js";

const scene = { id: "gcp-deploy", title: "GCP・デプロイ", applies: "GCPへデプロイする", keywords: ["gcloud"], notes: ["本番の作業は承認を確認する"] };

describe("wasurenagusa-rules の場面コマンド", () => {
  let memoryPath: string;
  let output: string;
  let errors: string;

  beforeEach(() => {
    mkdirSync(".tmp", { recursive: true });
    memoryPath = mkdtempSync(join(".tmp", "rules-scenes-"));
    vi.spyOn(configModule, "getMemoryPath").mockReturnValue(memoryPath);
    vi.spyOn(configModule, "getCliMemoryDirectory").mockReturnValue(join(memoryPath, "legacy-store"));
    vi.stubEnv("WASURENAGUSA_SCENES_PATH", "");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE", "off");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_URL", "");
    vi.stubEnv("WASURENAGUSA_SCENE_THRESHOLD", "");
    output = "";
    errors = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { output += String(chunk); return true; });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { errors += String(chunk); return true; });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(memoryPath, { recursive: true, force: true });
  });

  function writeScenes(scenes: unknown[]): void {
    writeFileSync(join(memoryPath, "scenes.json"), JSON.stringify({ version: 1, scenes }));
  }

  function openFixtureStorage(): SQLiteStorage {
    const dbPath = join(memoryPath, "memory.db");
    const storage = new SQLiteStorage(dbPath);
    storage.initialize(memoryPath);
    const db = new Database(dbPath);
    initializeCorrectionSchema(db);
    db.close();
    return storage;
  }

  it("inject-subは従来の指摘の後ろに、重複を除いた場面の注意を毎回出す", async () => {
    const storage = openFixtureStorage();
    const project = "synthetic-project";
    const rule = "gcloud の実行先を確認する";
    recordExplicitRule(storage, { rule, scene: "GCP・デプロイ", project });
    storage.close();
    writeScenes([{ ...scene, notes: [rule, ...scene.notes] }]);
    const expected = `オーナーの過去の指摘（今回関係）\n- ${rule}\n\n場面の注意（今回関係）\n[${scene.title}]\n- ${scene.notes[0]}\n`;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      output = "";
      expect(await main(["inject-sub", "--project", project, "--query", "gcloud deploy"])).toBe(0);
      expect(output).toBe(expected);
    }
    expect(existsSync(join(memoryPath, "tmp", "scene-emitted"))).toBe(false);
  });

  it("inject-subは指摘が0件でも場面の注意を出す", async () => {
    openFixtureStorage().close();
    writeScenes([scene]);
    expect(await main(["inject-sub", "--query", "GCLOUD"])).toBe(0);
    expect(output).toBe(`場面の注意（今回関係）\n[${scene.title}]\n- ${scene.notes[0]}\n`);
  });

  it.each(["missing", "unopenable", "index-only"])("inject-subは指摘を取得できなくても場面の注意だけを出す (%s)", async (databaseState) => {
    const dbPath = join(memoryPath, configModule.config.sqliteFile);
    if (databaseState === "unopenable") {
      mkdirSync(dbPath);
    } else if (databaseState === "index-only") {
      const storage = new SQLiteStorage(dbPath);
      storage.initialize(memoryPath);
      storage.close();
    }
    writeScenes([scene]);

    expect(await main(["inject-sub", "--query", scene.keywords[0]])).toBe(0);
    expect(output).toBe(`${renderScenes([{ ...scene, enabled: true }], []).text}\n`);
    expect(errors).toBe("");
  });

  it("inject-subは無応答でもコマンド開始から2500msで指摘と語の照合結果を出す", async () => {
    const storage = openFixtureStorage();
    const project = "synthetic-project";
    const rule = "gcloud の実行先を確認する";
    recordExplicitRule(storage, { rule, scene: "GCP・デプロイ", project });
    storage.close();
    writeScenes([scene]);
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE", "jev");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_API_KEY", randomUUID());
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_TIMEOUT_MS", "3000");
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const startedAt = Date.now();
    const storageOpenMs = 400;
    const openStorage = SQLiteStorage.openExistingForHook.bind(SQLiteStorage);
    vi.spyOn(SQLiteStorage, "openExistingForHook").mockImplementationOnce((...args) => {
      vi.setSystemTime(startedAt + storageOpenMs);
      return openStorage(...args);
    });
    let notifyRequestStarted: () => void;
    const requestStarted = new Promise<void>((resolve) => { notifyRequestStarted = resolve; });
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(() => {
      notifyRequestStarted();
      return new Promise(() => {});
    });
    vi.stubGlobal("fetch", fetchFn);
    const result = main(["inject-sub", "--project", project, "--query", "gcloud deploy"]);
    await requestStarted;
    await vi.advanceTimersByTimeAsync(2500 - storageOpenMs - 1);
    const signal = fetchFn.mock.calls[0][1]?.signal;
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    expect(await result).toBe(0);
    expect(Date.now() - startedAt).toBe(2500);
    expect(output).toBe(`オーナーの過去の指摘（今回関係）\n- ${rule}\n\n場面の注意（今回関係）\n[${scene.title}]\n- ${scene.notes[0]}\n`);
    expect(errors).toBe("");
  });

  it("ログの書き込みに失敗しても場面の注意は出る", async () => {
    openFixtureStorage().close();
    writeScenes([scene]);
    writeFileSync(join(memoryPath, "logs"), "directory unavailable");
    expect(await main(["inject-sub", "--query", "gcloud"])).toBe(0);
    expect(output).toContain(scene.notes[0]);
    expect(errors).toBe("");
  });

  it("scene-checkは確率と採用したIDをJSONで出し、本文と鍵をログに残さない", async () => {
    writeScenes([scene, { ...scene, id: "another", title: "別場面" }]);
    const text = "この依頼文でgcloudを実行する";
    const key = randomUUID();
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE", "jev");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_API_KEY", key);
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(
      '{"model":"jev-latest","answers":{"gcp-deploy":{"noul":0.9},"another":{"noul":0.2}}}',
    ));
    vi.stubGlobal("fetch", fetchFn);

    expect(await main(["scene-check", "--text", text, "--kind", "delegation", "--json"])).toBe(0);
    expect(JSON.parse(output)).toEqual({ route: "judge", assessments: [
      { id: scene.id, probability: 0.9 }, { id: "another", probability: 0.2 },
    ], selectedSceneIds: [scene.id] });
    expect(JSON.parse(String(fetchFn.mock.calls[0][1]?.body)).state).toBe(`AI がサブに出す依頼文: ${text}`);
    expect(existsSync(join(memoryPath, "tmp", "scene-emitted"))).toBe(false);

    const logDir = join(memoryPath, "logs");
    const names = readdirSync(logDir);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^scene-judge-\d{4}-\d{2}-\d{2}\.jsonl$/u);
    const log = readFileSync(join(logDir, names[0]), "utf8");
    expect(JSON.parse(log)).toEqual({ ts: expect.any(String), kind: "delegation", route: "judge", askedSceneCount: 2,
      durationMs: expect.any(Number), emittedSceneIds: [scene.id] });
    expect(`${log}${output}${errors}`).not.toContain(text);
    expect(`${log}${output}${errors}`).not.toContain(key);
  });

  it("scene-checkの通常出力にはfallbackと語の照合結果が出る", async () => {
    writeScenes([scene, { ...scene, id: "another", keywords: ["関係しない語"] }]);
    expect(await main(["scene-check", "--text", "GCLOUD"])).toBe(0);
    expect(output).toBe('fallback\ngcp-deploy\ttrue\nanother\tfalse\nselectedSceneIds\t["gcp-deploy"]\n');
  });

  it("scene-checkは保存先のフォルダが無いときに何も作らない", async () => {
    writeScenes([scene]);
    vi.stubEnv("WASURENAGUSA_SCENES_PATH", join(memoryPath, "scenes.json"));
    const missingStore = join(memoryPath, "missing-store");
    vi.mocked(configModule.getMemoryPath).mockReturnValue(missingStore);

    expect(await main(["scene-check", "--text", "gcloud", "--json"])).toBe(0);
    expect(JSON.parse(output).selectedSceneIds).toEqual([scene.id]);
    expect(existsSync(missingStore)).toBe(false);
    expect(readdirSync(memoryPath)).toEqual(["scenes.json"]);
  });

  it("scene-listはDBを開かず、有効・無効の状態と注意の行数を1場面1行で出す", async () => {
    writeScenes([scene, { ...scene, id: "disabled", title: "無効の場面", notes: ["注意1行", "注意2行"], enabled: false }]);
    expect(await main(["scene-list"])).toBe(0);
    expect(output).toBe("gcp-deploy\tGCP・デプロイ\t1\ttrue\ndisabled\t無効の場面\t2\tfalse\n");
    expect(existsSync(join(memoryPath, "memory.db"))).toBe(false);
  });

  it("scene-scoreは場面の保存先から差と採点対象外の件数を出す", async () => {
    const privatePrompt = "架空の採点依頼";
    writeScenes([scene]);
    writeFileSync(join(memoryPath, "scenes-regression.json"), JSON.stringify({ version: 1, cases: [
      { text: privatePrompt, expect: ["another"], source: "manual", addedAt: "2026-12-16T00:00:00Z" },
      { text: "gcloud", expect: [scene.id], source: "auto", addedAt: "2026-12-16T01:00:00Z" },
    ] }));
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE", "jev");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_API_KEY", "synthetic-judge-key");
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async (_url, options) => {
      if (JSON.parse(String(options?.body)).state.endsWith("gcloud")) return new Response("unavailable", { status: 503 });
      return Response.json({ answers: { [scene.id]: { noul: 0.9 } } });
    }));

    expect(await main(["scene-score", "--json"])).toBe(0);
    expect(JSON.parse(output)).toEqual({
      correct: 0, missed: 1, extra: 1, skipped: 1,
      mismatches: [{ caseNumber: 1, missed: ["another"], extra: [scene.id] }],
    });
    output = "";
    expect(await main(["scene-score"])).toBe(0);
    expect(output).toContain("正しく出た\t0\n逃した\t1\n余分\t1\n採点から外した\t1");
    expect(output).not.toContain(privatePrompt);
    expect(errors).toBe("");
    expect(readdirSync(memoryPath).sort()).toEqual(["scenes-regression.json", "scenes.json"]);
  });

  it.each([
    ["壊れたJSON", '{"cases": ["synthetic input",'],
    ["異なるversion", '{"version":2,"cases":[]}'],
    ["壊れたUTF-8", Buffer.concat([Buffer.from('{"version":1,"cases":[],"note":"'), Buffer.from([0xc3]), Buffer.from('"}')])],
  ])("scene-scoreは%sで終了コード1と入力を含まないエラー1行を返す", async (_kind, contents) => {
    writeFileSync(join(memoryPath, "scenes-regression.json"), contents);

    expect(await main(["scene-score", "--json"])).toBe(1);
    expect(output).toBe("");
    expect(errors).toMatch(/^\[scene-score\][^\r\n]*\n$/u);
    expect(errors).not.toContain("synthetic input");
  });

  it("scene-scoreは正解表が無ければ全部0と終了コード0を返す", async () => {
    expect(await main(["scene-score", "--json"])).toBe(0);
    expect(JSON.parse(output)).toEqual({ correct: 0, missed: 0, extra: 0, skipped: 0, mismatches: [] });
    expect(errors).toBe("");
  });

  it("scene-reportはJSTの週ごとに発言の行だけと重複を除いた指摘を数える", async () => {
    vi.mocked(configModule.getCliMemoryDirectory).mockReturnValue(memoryPath);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-17T08:00:00+09:00"));
    writeScenes([scene, { ...scene, id: "zero", title: "件数が0の場面" }]);
    const logsPath = join(memoryPath, "logs");
    const reportsPath = join(memoryPath, "scene-feedback");
    mkdirSync(logsPath);
    mkdirSync(reportsPath);
    const promptContext = { sessionId: "A", transcriptPath: join(memoryPath, "session.jsonl"), alreadyEmittedSceneIds: [] };
    const log = (ts: string, kind: string, context: object = {}) => JSON.stringify({
      ts, kind, route: "judge", durationMs: 12, askedSceneCount: 1, emittedSceneIds: [scene.id], ...context,
    });
    writeFileSync(join(logsPath, "scene-judge-2026-12-13.jsonl"), log("2026-12-13T23:59:59.999+09:00", "prompt", promptContext));
    writeFileSync(join(logsPath, "scene-judge-2026-12-14.jsonl"), [
      "{broken", log("2026-12-13T15:00:00.000Z", "delegation"),
      log("2026-12-14T09:00:00+09:00", "delegation"), log("2026-12-14T09:30:00+09:00", "delegation"),
      log("2026-12-14T10:00:00+09:00", "prompt", promptContext), log("2026-12-14T10:00:00+09:00", "other"),
      log("2026-12-14T10:30:00+09:00", "prompt"),
    ].join("\n"));
    const beforeMonday = { at: "2026-12-13T14:59:59.999Z", sessionId: "A", rule: "確認する", scene: "確認",
      sceneId: scene.id, kind: "shown_not_followed", probability: 0.9 };
    const onMonday = { ...beforeMonday, at: "2026-12-13T15:00:00.000Z", kind: "not_shown" };
    const noScene = { ...onMonday, rule: "別の確認", sceneId: null, kind: "no_scene", probability: null };
    const unjudged = { ...beforeMonday, sessionId: "B", sceneId: null, kind: "unjudged", probability: null };
    const removedScene = { ...onMonday, sessionId: "C", sceneId: "removed" };
    writeFileSync(join(reportsPath, "2026-12-15.json"), JSON.stringify({ corrections: [beforeMonday, onMonday, noScene, unjudged, removedScene] }));
    writeFileSync(join(reportsPath, "2026-12-16.json"), JSON.stringify({ corrections: [
      { ...onMonday, at: "2026-12-14T00:00:00.000+09:00" }, noScene, unjudged,
    ] }));
    writeFileSync(join(reportsPath, "2026-12-17.json"), "{broken");

    expect(await main(["scene-report", "--weeks", "2", "--json"])).toBe(0);
    expect(JSON.parse(output)).toEqual({
      weeks: ["2026-12-07", "2026-12-14"],
      scenes: [
        { sceneId: scene.id, title: scene.title, weeks: [
          { shown: 1, not_shown: 0, shown_not_followed: 1 }, { shown: 1, not_shown: 1, shown_not_followed: 0 },
        ] },
        { sceneId: "removed", title: "removed", weeks: [
          { shown: 0, not_shown: 0, shown_not_followed: 0 }, { shown: 0, not_shown: 1, shown_not_followed: 0 },
        ] },
      ],
      totals: [{ no_scene: 0, unjudged: 1 }, { no_scene: 1, unjudged: 0 }],
    });
    output = "";
    expect(await main(["scene-report", "--weeks", "2"])).toBe(0);
    expect(output.trimEnd().split("\n")).toEqual([
      "出した回数 / not_shown / shown_not_followed",
      "| 場面 | 2026-12-07 | 2026-12-14 |",
      "| --- | --- | --- |",
      `| ${scene.title} | 1/0/1 | 1/1/0 |`,
      "| removed | 0/0/0 | 0/1/0 |",
      "| no_scene / unjudged | 0/1 | 1/0 |",
    ]);
    output = "";
    expect(await main(["scene-report", "--json"])).toBe(0);
    expect(JSON.parse(output).weeks).toEqual(["2026-11-23", "2026-11-30", "2026-12-07", "2026-12-14"]);
    expect(errors).toBe("");
  });

  it("scene-reportは場面と同じ保存先で発言ログを読む", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-17T08:00:00+09:00"));
    writeScenes([scene]);
    const logsPath = join(memoryPath, "logs");
    mkdirSync(logsPath);
    writeFileSync(join(logsPath, "scene-judge-2026-12-17.jsonl"), JSON.stringify({
      ts: "2026-12-17T07:00:00+09:00", kind: "prompt", route: "fallback", durationMs: 12, askedSceneCount: 0,
      emittedSceneIds: [scene.id], sessionId: "A", transcriptPath: join(memoryPath, "session.jsonl"), alreadyEmittedSceneIds: [],
    }));

    expect(await main(["scene-report", "--weeks", "1", "--json"])).toBe(0);
    expect(JSON.parse(output).scenes).toEqual([
      { sceneId: scene.id, title: scene.title, weeks: [{ shown: 1, not_shown: 0, shown_not_followed: 0 }] },
    ]);
  });

  it("入力不足・未対応の種類ではusageを出し、入力した文を返さない", async () => {
    expect(await main(["scene-check"])).toBe(2);
    expect(await main(["scene-check", "--kind", "private-kind", "--text", "この文は返さない"])).toBe(2);
    expect(output).toBe("");
    expect(errors).toContain("scene-check|scene-list");
    expect(errors).not.toContain("この文は返さない");
    expect(errors).not.toContain("private-kind");
  });
});
