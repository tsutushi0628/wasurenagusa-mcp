import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as configModule from "../config.js";
import * as regressionModule from "../scenes/regression.js";
import { main } from "./scene-feedback.js";

const targetDay = "2026-12-17";
const outputDay = "2026-12-18";
const shownAt = `${targetDay}T10:00:00+09:00`;
const correctedAt = `${targetDay}T01:05:00.000Z`;
const ownerQuote = "指摘の架空原文";
const judgeKey = "synthetic-judge-key";
const rule = "再実行前に設定を照合する";
const scene = "作業を再実行する場面";
const previousPrompt = "正解表の候補になる架空の依頼";

function human(at: string, content: string | object[]) {
  return { type: "user", timestamp: at, origin: { kind: "human" }, message: { role: "user", content } };
}

function tool(at: string, inputs: Array<{ name: string; input: object }>) {
  return { type: "assistant", timestamp: at, message: { role: "assistant", content: [
    { type: "text", text: "対応する" },
    ...inputs.map(({ name, input }, index) => ({ type: "tool_use", id: `tool-${index}`, name, input })),
  ] } };
}

function ordinaryCorrection(at: string = correctedAt) {
  return tool(at, [{ name: "mcp__wasurenagusa__correction_record", input: { rule, scene, quote: ownerQuote } }]);
}

describe("wasurenagusa-scene-feedback", () => {
  let memoryPath: string;
  let logPath: string;
  let resultPath: string;
  let tablePath: string;
  let stdout: string;
  let stderr: string;

  beforeEach(() => {
    mkdirSync(".tmp", { recursive: true });
    memoryPath = mkdtempSync(join(".tmp", "scene-feedback-"));
    vi.spyOn(configModule, "getMemoryPath").mockReturnValue(memoryPath);
    vi.spyOn(configModule, "getCliMemoryDirectory").mockReturnValue(memoryPath);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(`${outputDay}T06:30:00+09:00`));
    for (const [key, value] of Object.entries({
      WASURENAGUSA_SCENES_PATH: "",
      WASURENAGUSA_SCENE_JUDGE: "jev",
      WASURENAGUSA_SCENE_JUDGE_API_KEY: judgeKey,
      WASURENAGUSA_SCENE_JUDGE_API_KEY_FILE: "",
      WASURENAGUSA_SCENE_JUDGE_URL: "",
      WASURENAGUSA_SCENE_JUDGE_TIMEOUT_MS: "",
      WASURENAGUSA_SCENE_THRESHOLD: "0.55",
    })) vi.stubEnv(key, value);
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response("unavailable", { status: 503 })));
    mkdirSync(join(memoryPath, "logs"));
    logPath = join(memoryPath, "logs", `scene-judge-${targetDay}.jsonl`);
    resultPath = join(memoryPath, "scene-feedback", `${outputDay}.json`);
    tablePath = join(memoryPath, "scenes-regression.json");
    writeFileSync(join(memoryPath, "scenes.json"), JSON.stringify({ version: 1, scenes: [
      { id: "x", title: "再実行", applies: scene, notes: ["設定を照合する"], keywords: ["架空原文"] },
      { id: "y", title: "整理", applies: "記録を整理する場面", notes: ["順に整理する"] },
      { id: "disabled", title: "無効", applies: scene, notes: ["無効の注意"], enabled: false },
    ] }));
    stdout = "";
    stderr = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { stdout += String(chunk); return true; });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { stderr += String(chunk); return true; });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(memoryPath, { recursive: true, force: true });
  });

  function transcript(name: string, rows: Array<object | string>): string {
    const path = join(memoryPath, `${name}.jsonl`);
    writeFileSync(path, rows.map((row) => typeof row === "string" ? row : JSON.stringify(row)).join("\n"));
    return path;
  }

  function selection(sessionId: string, transcriptPath: string | null, options: {
    ts?: string; emittedSceneIds?: string[]; alreadyEmittedSceneIds?: string[];
  } = {}) {
    return {
      ts: shownAt, kind: "prompt", route: "judge", askedSceneCount: 2, durationMs: 12, emittedSceneIds: [],
      sessionId, transcriptPath, alreadyEmittedSceneIds: [], ...options,
    };
  }

  function writeLog(rows: Array<object | string>, path: string = logPath): void {
    writeFileSync(path, rows.map((row) => typeof row === "string" ? row : JSON.stringify(row)).join("\n"));
  }

  function prepareNotShown(): void {
    const path = transcript("not-shown", [
      human(`${targetDay}T09:58:00+09:00`, previousPrompt), human(shownAt, "指摘された番の発言"), ordinaryCorrection(),
    ]);
    writeLog([selection("not-shown", path)]);
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ answers: { x: { noul: 0.9 } } })));
  }

  it("場面と同じ保存先でログを読み夜の採点結果を書く", async () => {
    vi.mocked(configModule.getCliMemoryDirectory).mockReturnValue(join(memoryPath, "legacy-store"));
    prepareNotShown();

    expect(await main([])).toBe(0);
    expect(JSON.parse(readFileSync(resultPath, "utf8")).counts.not_shown).toBe(1);
    expect(existsSync(join(memoryPath, "legacy-store"))).toBe(false);
  });

  it.each([
    { label: "指摘の発言より前", shownTime: "09:59:59.999", kind: "shown_not_followed", name: "correction_record" },
    { label: "指摘の発言と同時", shownTime: "10:00:00.000", kind: "not_shown", name: "correction_record" },
    { label: "指摘の発言より後で呼び出しより前", shownTime: "10:00:01.000", kind: "not_shown", name: "correction_recur" },
  ])("注意が $label に出たとき $kind と判定する", async ({ shownTime, kind, name }) => {
    const path = transcript("correction-turn", [
      human(`${targetDay}T09:55:00+09:00`, previousPrompt),
      human(shownAt, "指摘をした発言"),
      tool(correctedAt, [{ name, input: { rule, scene, query: rule, quote: ownerQuote } }]),
    ]);
    writeLog([selection("correction-turn", path, { ts: `${targetDay}T${shownTime}+09:00`, emittedSceneIds: ["x"] })]);
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(Response.json({ answers: { x: { noul: 0.9 } } })));

    expect(await main([])).toBe(0);
    expect(JSON.parse(readFileSync(resultPath, "utf8")).corrections).toEqual([
      expect.objectContaining({ at: correctedAt, sessionId: "correction-turn", kind }),
    ]);
    if (kind === "not_shown") {
      expect(JSON.parse(readFileSync(tablePath, "utf8")).cases).toEqual([expect.objectContaining({ text: previousPrompt })]);
    } else {
      expect(existsSync(tablePath)).toBe(false);
    }
  });

  it("別のターンで同じ発言が続くときも直前の発言時刻を使う", async () => {
    const repeated = "設定を照合してから実行して";
    const sessionId = "repeated-correction-prompt";
    const path = transcript(sessionId, [
      human(`${targetDay}T09:55:00+09:00`, repeated),
      { type: "assistant", timestamp: `${targetDay}T09:57:00+09:00`, message: { role: "assistant", content: [{ type: "text", text: "実行しました" }] } },
      human(shownAt, repeated), ordinaryCorrection(),
    ]);
    writeLog([selection(sessionId, path, { ts: `${targetDay}T09:56:00+09:00`, emittedSceneIds: ["x"] })]);
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(Response.json({ answers: { x: { noul: 0.9 } } })));

    expect(await main([])).toBe(0);
    expect(JSON.parse(readFileSync(resultPath, "utf8")).corrections).toEqual([
      expect.objectContaining({ sessionId, kind: "shown_not_followed" }),
    ]);
    expect(existsSync(tablePath)).toBe(false);
  });

  it("指摘より前の出力だけを使い、4分類と読めなかったセッションを保存する", async () => {
    const previous = "前の架空の依頼\n続き";
    const originalTurn = "注意が必要だったという架空の発言";
    const shared = transcript("with-history", [ordinaryCorrection()]);
    const missed = transcript("missed", [
      human(`${targetDay}T00:01:00.000Z`, [{ type: "text", text: "前の架空の依頼" }, { type: "text", text: "続き" }]),
      `{broken${"🗂".repeat(20_000)}`,
      human(`${targetDay}T00:59:00.000Z`, originalTurn),
      human(`${targetDay}T01:04:00.000Z`, "keep-alive: 自動通知"),
      human(`${targetDay}T01:04:11.000Z`, [{ type: "tool_result", tool_use_id: "fixture", content: "道具の返却" }]),
      tool(correctedAt, [
        { name: "mcp__wasurenagusa__correction_recorder", input: { rule: "対象外" } },
        { name: "mcp__wasurenagusa__correction_recur", input: { query: "繰り返した規則", quote: ownerQuote, scene: "対象外" } },
      ]),
      ordinaryCorrection("2026-12-18T00:00:00+09:00"),
    ]);
    const noScene = transcript("no-scene", [tool(correctedAt, [{ name: "correction_record", input: { rule: "別の指摘" } }])]);
    const unjudged = transcript("unjudged", [
      human(`${targetDay}T09:45:00+09:00`, "採点対象になり得る架空の本文"),
      human(shownAt, "判定に失敗した指摘の発言"),
      tool(correctedAt, [{ name: "correction_record", input: { rule: "判定停止", quote: ownerQuote } }]),
    ]);
    writeLog([
      "{broken",
      selection("missed", missed, { ts: `${targetDay}T10:05:00+09:00`, emittedSceneIds: ["x"] }),
      selection("missed", missed),
      selection("after-correction", shared, { ts: `${targetDay}T10:06:00+09:00`, emittedSceneIds: ["x"], alreadyEmittedSceneIds: ["x"] }),
      selection("shown", shared, { emittedSceneIds: ["x"] }),
      selection("before-window", shared, { alreadyEmittedSceneIds: ["x"] }),
      selection("no-scene", noScene),
      selection("unjudged", unjudged),
      selection("missing", join(memoryPath, "missing-transcript.jsonl")),
      selection("directory", memoryPath),
      selection("no-path", null),
      { ts: shownAt, kind: "prompt", emittedSceneIds: ["x"], transcriptPath: shared },
      { ...selection("delegation", shared, { emittedSceneIds: ["x"] }), kind: "delegation" },
    ]);

    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (_url, options) => {
      const { state, questions } = JSON.parse(String(options?.body));
      expect(Object.keys(questions)).toEqual(["x", "y"]);
      if (state.includes("判定停止")) throw new Error(`${judgeKey} ${ownerQuote} ${previous}`);
      if (state.includes("別の指摘")) return Response.json({ answers: { x: { noul: 0.1 }, y: { noul: 0.1 } } });
      return Response.json({ answers: { x: { noul: 0.9 }, y: { noul: 0.8 } } });
    });
    vi.stubGlobal("fetch", fetchFn);

    expect(await main(["--days", "1"])).toBe(0);
    const saved = readFileSync(resultPath, "utf8");
    const result = JSON.parse(saved);
    expect(result).toMatchObject({
      period: { since: `${targetDay}T00:00:00.000+09:00`, until: `${outputDay}T00:00:00.000+09:00` },
      sessionsSeen: 9, unreadableSessions: 3, regressionCasesAdded: 1,
      counts: { not_shown: 2, shown_not_followed: 2, no_scene: 1, unjudged: 1 },
    });
    expect(result.corrections).toEqual(expect.arrayContaining([
      { at: correctedAt, sessionId: "shown", sceneId: "x", kind: "shown_not_followed", probability: 0.9, rule, scene },
      { at: correctedAt, sessionId: "before-window", sceneId: "x", kind: "shown_not_followed", probability: 0.9, rule, scene },
      { at: correctedAt, sessionId: "after-correction", sceneId: "x", kind: "not_shown", probability: 0.9, rule, scene },
      { at: correctedAt, sessionId: "missed", sceneId: "x", kind: "not_shown", probability: 0.9, rule: "繰り返した規則", scene: "" },
      { at: correctedAt, sessionId: "no-scene", sceneId: null, kind: "no_scene", probability: null, rule: "別の指摘", scene: "" },
      { at: correctedAt, sessionId: "unjudged", sceneId: null, kind: "unjudged", probability: null, rule: "判定停止", scene: "" },
    ]));
    expect(result.corrections).toHaveLength(6);
    const states = fetchFn.mock.calls.map(([, options]) => JSON.parse(String(options?.body)).state);
    expect(states).toContain(`オーナーの指摘: ${ownerQuote}\n次回の行動: ${rule}\n場面: ${scene}`);
    expect(states).toContain(`オーナーの指摘: ${ownerQuote}\n次回の行動: 繰り返した規則`);
    expect(states).toContain("次回の行動: 別の指摘");
    const table = readFileSync(tablePath, "utf8");
    expect(JSON.parse(table)).toEqual({ version: 1, cases: [{
      text: previous, expect: ["x"], source: "auto", addedAt: expect.any(String), note: "not_shown",
    }] });
    for (const privateValue of [previous, originalTurn, ownerQuote, judgeKey]) {
      expect(`${saved}${stdout}${stderr}`).not.toContain(privateValue);
    }
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).not.toHaveProperty("corrections");

    expect(await main([])).toBe(0);
    expect(readdirSync(join(memoryPath, "scene-feedback"))).toEqual([`${outputDay}.json`]);
    expect(JSON.parse(readFileSync(resultPath, "utf8")).regressionCasesAdded).toBe(0);
    expect(readFileSync(tablePath, "utf8")).toBe(table);
  });

  it("本文700字は追加し、701字、指摘を受けた番、先行する人の発言がない場合は追加しない", async () => {
    const at = `${targetDay}T09:30:00+09:00`;
    const longPrompt = "🗂".repeat(701);
    const limitPrompt = "🗂".repeat(700);
    const rows = [limitPrompt, longPrompt, ""].map((text, index) => {
      const sessionId = `length-${index}`;
      const prompts = text ? [human(at, text)] : [];
      const path = transcript(sessionId, [
        ...prompts,
        { type: "attachment", timestamp: shownAt, origin: { kind: "human" }, attachment: {
          type: "queued_command", commandMode: "prompt", prompt: "指摘された番の発言",
        } },
        ordinaryCorrection(),
      ]);
      return selection(sessionId, path);
    });
    writeLog(rows);
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ answers: { x: { noul: 0.55 } } })));

    expect(await main([])).toBe(0);
    expect(JSON.parse(readFileSync(resultPath, "utf8")).counts.not_shown).toBe(3);
    expect(JSON.parse(readFileSync(tablePath, "utf8")).cases.map(({ text }: { text: string }) => text)).toEqual([limitPrompt]);
  });

  it.each([
    ["壊れたJSON", "{broken"],
    ["壊れたUTF-8", Buffer.concat([
      Buffer.from('{"version":1,"cases":[{"text":"'), Buffer.from([0xff]),
      Buffer.from(`","expect":["x"],"source":"manual","addedAt":"${shownAt}"}]}`),
    ])],
    ["異なる版", '{"version":2,"cases":[]}'],
    ["異なる形", '{"version":1,"cases":null}'],
    ["正しい100件とnoteがnullの1件", JSON.stringify({ version: 1, cases: Array.from({ length: 101 }, (_, index) => ({
      text: `手で追加した架空の依頼 ${index}`, expect: ["x"], source: "manual", addedAt: shownAt,
      note: index === 100 ? null : "手作業",
    })) })],
  ])("正解表が%sでも上書きせず日報を保存する", async (_description, contents) => {
    prepareNotShown();
    writeFileSync(tablePath, contents);
    const before = readFileSync(tablePath);

    expect(await main([])).toBe(0);
    expect(readFileSync(tablePath).equals(before)).toBe(true);
    expect(JSON.parse(readFileSync(resultPath, "utf8"))).toMatchObject({
      counts: { not_shown: 1 }, regressionCasesAdded: 0, regressionAppendSkipped: 1,
    });
    expect(stderr).toBe("");
  });

  it.each([
    { ageMinutes: 11, legacy: false, added: 1 },
    { ageMinutes: 11, legacy: true, added: 1 },
    { ageMinutes: 10, legacy: false, added: 0 },
    { ageMinutes: 1, legacy: false, added: 0 },
  ])("$ageMinutes 分前のロック（旧形式 $legacy）があっても先に日報を保存する", async ({ ageMinutes, legacy, added }) => {
    prepareNotShown();
    const lockPath = `${tablePath}.lock`;
    const createdAt = new Date(Date.now() - ageMinutes * 60_000);
    const contents = legacy ? "" : `${createdAt.toISOString()}\n`;
    writeFileSync(lockPath, contents);
    if (legacy) utimesSync(lockPath, createdAt, createdAt);
    const append = regressionModule.appendRegressionCases;
    let countsBeforeAppend: unknown;
    vi.spyOn(regressionModule, "appendRegressionCases").mockImplementation(async (...args) => {
      if (existsSync(resultPath)) countsBeforeAppend = JSON.parse(readFileSync(resultPath, "utf8")).counts;
      return append(...args);
    });

    expect(await main([])).toBe(0);
    expect(countsBeforeAppend).toMatchObject({ not_shown: 1 });
    expect(JSON.parse(readFileSync(resultPath, "utf8"))).toMatchObject({
      counts: { not_shown: 1 }, regressionCasesAdded: added, regressionAppendSkipped: 1 - added,
    });
    if (added === 1) {
      expect(existsSync(lockPath)).toBe(false);
      expect(JSON.parse(readFileSync(tablePath, "utf8")).cases).toEqual([expect.objectContaining({ text: previousPrompt })]);
    } else {
      expect(readFileSync(lockPath, "utf8")).toBe(contents);
      expect(existsSync(tablePath)).toBe(false);
    }
    expect(stderr).toBe("");
  });

  const nonHumanAt = `${targetDay}T10:04:00+09:00`;
  it.each([
    ["中断", human(nonHumanAt, "  [Request interrupted by user]  ")],
    ["コマンド", human(nonHumanAt, [{ type: "text", text: " <command-name>/model</command-name>\n<command-message>model</command-message>" }])],
    ["コマンド出力", human(nonHumanAt, "\n<local-command-stdout>Set model</local-command-stdout>")],
    ["コマンド注記", human(nonHumanAt, " <local-command-caveat>Generated by a command</local-command-caveat>")],
    ["圧縮の要約", { ...human(nonHumanAt, "圧縮の要約"), isCompactSummary: true }],
    ["transcript専用行", { ...human(nonHumanAt, "表示用の本文"), isVisibleInTranscriptOnly: true }],
    ["IDEの情報だけ", human(nonHumanAt, [
      { type: "text", text: " <ide_opened_file>example.ts</ide_opened_file>" },
      { type: "text", text: "<ide_selection>selected</ide_selection>" },
    ])],
  ])("%sの行を人の発言に数えない", async (_description, row) => {
    const path = transcript("ignored-prompt", [
      human(`${targetDay}T09:58:00+09:00`, previousPrompt), human(shownAt, "指摘された番の発言"), row, ordinaryCorrection(),
    ]);
    writeLog([selection("ignored-prompt", path)]);
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ answers: { x: { noul: 0.9 } } })));

    expect(await main([])).toBe(0);
    expect(JSON.parse(readFileSync(tablePath, "utf8")).cases).toEqual([expect.objectContaining({ text: previousPrompt })]);
  });

  it("大きなtranscriptからIDEブロックと重複発言を除き、直近2件を使う", async () => {
    const current = "指摘された番の発言";
    const rows = Array.from({ length: 1200 }, (_, index) => human(`${targetDay}T09:00:00+09:00`, `以前の架空の発言 ${index}`));
    const path = join(memoryPath, "large-transcript.jsonl");
    const contents = [
      ...rows,
      human(`${targetDay}T09:58:00+09:00`, [
        { type: "text", text: `<ide_opened_file>${"🗂".repeat(20_000)}</ide_opened_file>` },
        { type: "text", text: previousPrompt },
        { type: "text", text: "<ide_selection>selected</ide_selection>" },
      ]),
      human(shownAt, current),
      { type: "attachment", timestamp: nonHumanAt, attachment: {
        type: "queued_command", commandMode: "prompt", origin: { kind: "human" }, prompt: current,
      } },
      ordinaryCorrection(),
    ].map((row) => JSON.stringify(row)).join("\r\n");
    writeFileSync(path, contents);
    expect(Buffer.byteLength(contents)).toBeGreaterThan(192 * 1024);
    writeLog([selection("large-transcript", path)]);
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ answers: { x: { noul: 0.9 } } })));

    expect(await main([])).toBe(0);
    expect(JSON.parse(readFileSync(resultPath, "utf8")).regressionCasesAdded).toBe(1);
    expect(JSON.parse(readFileSync(tablePath, "utf8")).cases).toEqual([expect.objectContaining({ text: previousPrompt })]);
  });

  it.each([true, false])("前日23:58の出力は日付をまたいだ指摘に使う（当日のログ %s）", async (hasMorningLog) => {
    const previousDay = "2026-12-16";
    const beforeMidnight = `${previousDay}T23:58:00+09:00`;
    const afterMidnight = `${targetDay}T00:03:00+09:00`;
    const morning = `${targetDay}T09:00:00+09:00`;
    const path = transcript("midnight", [
      human(`${previousDay}T23:55:00+09:00`, previousPrompt), human(`${previousDay}T23:58:30+09:00`, "前日から続く発言"),
      ordinaryCorrection(`${previousDay}T23:59:00+09:00`), ordinaryCorrection(afterMidnight), human(morning, "翌朝の発言"),
    ]);
    writeLog([selection("midnight", path, { ts: beforeMidnight, emittedSceneIds: ["x"] })],
      join(memoryPath, "logs", `scene-judge-${previousDay}.jsonl`));
    if (hasMorningLog) writeLog([selection("midnight", path, { ts: morning, alreadyEmittedSceneIds: ["x"] })]);
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ answers: { x: { noul: 0.9 } } })));

    expect(await main([])).toBe(0);
    expect(JSON.parse(readFileSync(resultPath, "utf8"))).toMatchObject({
      sessionsSeen: 1, counts: { shown_not_followed: 1, not_shown: 0 }, regressionCasesAdded: 0,
      corrections: [{ at: afterMidnight, sessionId: "midnight", sceneId: "x", kind: "shown_not_followed" }],
    });
    expect(existsSync(tablePath)).toBe(false);
  });

  it("判定の設定が100msでも夜のジョブは2999msまで待機し、3000msで打ち切る", async () => {
    prepareNotShown();
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date(`${outputDay}T06:30:00+09:00`));
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_TIMEOUT_MS", "100");
    let signalStarted!: (signal: AbortSignal) => void;
    const requestStarted = new Promise<AbortSignal>((resolve) => { signalStarted = resolve; });
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation((_url, options) => {
      signalStarted(options?.signal as AbortSignal);
      return new Promise(() => {});
    }));

    const job = main(["--dry-run"]);
    const signal = await requestStarted;
    const startedAt = Date.now();
    expect(process.env.WASURENAGUSA_SCENE_JUDGE_TIMEOUT_MS).toBe("100");
    await vi.advanceTimersByTimeAsync(2999);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(Date.now() - startedAt).toBe(3000);
    expect(signal.aborted).toBe(true);
    expect(await job).toBe(0);
    expect(JSON.parse(stdout).counts.unjudged).toBe(1);
  });

  it("dry-runは日付をまたいで対象を読み、正解表と結果と既存ログの内容を保つ", async () => {
    const path = transcript("dry-run", [
      human("2026-12-16T23:59:59+09:00", "正解表に追加できる発言"),
      human(shownAt, "次の発言"),
      ordinaryCorrection(),
    ]);
    const oldLogPath = join(memoryPath, "logs", "scene-judge-2026-12-16.jsonl");
    writeLog([selection("dry-run", path, { ts: "2026-12-16T12:00:00+09:00" })], oldLogPath);
    mkdirSync(join(memoryPath, "scene-feedback"));
    writeFileSync(resultPath, "existing result");
    writeFileSync(tablePath, '{"version":1,"cases":[]}');
    const filesBefore = readdirSync(memoryPath, { recursive: true }).sort();
    const inputsBefore = [tablePath, resultPath, oldLogPath, path].map((file) => readFileSync(file, "utf8"));
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ answers: { x: { noul: 0.9 } } })));

    expect(await main(["--dry-run", "--days", "2"])).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({
      period: { since: "2026-12-16T00:00:00.000+09:00" }, sessionsSeen: 1, regressionCasesAdded: 0,
      counts: { not_shown: 1 }, corrections: [{ sessionId: "dry-run", sceneId: "x" }],
    });
    expect(readdirSync(memoryPath, { recursive: true }).sort()).toEqual(filesBefore);
    expect([tablePath, resultPath, oldLogPath, path].map((file) => readFileSync(file, "utf8"))).toEqual(inputsBefore);
    expect(stderr).toBe("");
  });

  it("判定に送る文は4000字で切り、結果に鍵や原文が重複する箇所を伏せる", async () => {
    const quote = "🗂".repeat(4000);
    const path = transcript("private", [tool(correctedAt, [
      { name: "correction_record", input: { rule: `規則 ${judgeKey}`, scene: `場面 ${quote}`, quote } },
    ])]);
    writeLog([selection("private", path)]);
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ answers: { x: { noul: 0.1 } } }));
    vi.stubGlobal("fetch", fetchFn);

    expect(await main([])).toBe(0);
    const state = JSON.parse(String(fetchFn.mock.calls[0][1]?.body)).state;
    expect(Array.from(state)).toHaveLength(4000);
    expect(state).toBe(Array.from(`オーナーの指摘: ${quote}`).slice(0, 4000).join(""));
    const saved = readFileSync(resultPath, "utf8");
    expect(`${saved}${stdout}${stderr}`).not.toContain(judgeKey);
    expect(`${saved}${stdout}${stderr}`).not.toContain(quote);
  });

  it("夜の採点で判定役に送る原文・次回の行動・場面の鍵を伏せる", async () => {
    const syntheticKey = `sk-${"Example".repeat(5)}`;
    const path = transcript("redacted-state", [tool(correctedAt, [
      { name: "correction_record", input: { quote: `架空の指摘 ${syntheticKey}`, rule: `再確認 ${syntheticKey}`, scene: `照合 ${syntheticKey}` } },
    ])]);
    writeLog([selection("redacted-state", path)]);
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ answers: { x: { noul: 0.9 } } }));
    vi.stubGlobal("fetch", fetchFn);

    expect(await main([])).toBe(0);
    const body = String(fetchFn.mock.calls[0][1]?.body);
    expect(JSON.parse(body).state).toBe("オーナーの指摘: 架空の指摘 [REDACTED]\n次回の行動: 再確認 [REDACTED]\n場面: 照合 [REDACTED]");
    expect(`${body}${readFileSync(resultPath, "utf8")}${stdout}${stderr}`).not.toContain(syntheticKey);
  });

  it("鍵ファイルから判定役へ渡した鍵も保存・出力から除く", async () => {
    const keyPath = join(memoryPath, "judge-key");
    writeFileSync(keyPath, judgeKey + "\n");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_API_KEY", "");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_API_KEY_FILE", keyPath);
    const path = transcript("file-key", [tool(correctedAt, [
      { name: "correction_record", input: { rule: `照合する値 ${judgeKey}`, scene } },
    ])]);
    writeLog([selection("file-key", path)]);
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ answers: { x: { noul: 0.1 } } }));
    vi.stubGlobal("fetch", fetchFn);

    expect(await main([])).toBe(0);
    expect(fetchFn.mock.calls[0][1]?.headers).toMatchObject({ Authorization: `Bearer ${judgeKey}` });
    expect(JSON.parse(String(fetchFn.mock.calls[0][1]?.body)).state).toContain("照合する値 [REDACTED]");
    expect(JSON.parse(readFileSync(resultPath, "utf8")).corrections[0]).toMatchObject({
      kind: "no_scene", rule: "照合する値 [REDACTED]", scene,
    });
    expect(`${stdout}${stderr}`).not.toContain(judgeKey);
  });

  it("場面が無いときはno_scene、保存できないときは入力に関係しないエラーを返す", async () => {
    const path = transcript("no-defined-scene", [ordinaryCorrection()]);
    writeLog([selection("no-defined-scene", path)]);
    writeFileSync(join(memoryPath, "scenes.json"), '{"version":1,"scenes":[]}');
    expect(await main(["--dry-run"])).toBe(0);
    expect(JSON.parse(stdout).counts).toEqual({ not_shown: 0, shown_not_followed: 0, no_scene: 1, unjudged: 0 });
    expect(fetch).not.toHaveBeenCalled();
    expect(existsSync(join(memoryPath, "scene-feedback"))).toBe(false);
    expect(existsSync(tablePath)).toBe(false);
    expect(stderr).toBe("");

    writeFileSync(join(memoryPath, "scene-feedback"), `${judgeKey} ${ownerQuote}`);
    expect(await main([])).toBe(1);
    expect(stderr).toContain("scene-feedback");
    expect(stderr).not.toContain(judgeKey);
    expect(stderr).not.toContain(ownerQuote);
  });

  it("日数と引数の誤りは入力値をエラーに出さない", async () => {
    for (const args of [["--days"], ["--days", "0"], ["--days", "1.5"], ["--days", "2", "--days", "1"],
      ["--dry-run", "--dry-run"], [judgeKey]]) {
      expect(await main(args)).toBe(2);
    }
    expect(stderr).toContain("wasurenagusa-scene-feedback");
    expect(stderr).not.toContain(judgeKey);
    expect(stdout).toBe("");
  });
});
