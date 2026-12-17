import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectOwnerCorrections } from "../corrections/detector.js";
import { extractOwnerEvent } from "../corrections/events.js";
import { recordExplicitRule } from "../corrections/explicit.js";
import { selectCorrectionInjections } from "../corrections/injection-policy.js";
import { applyCorrectionEvidence } from "../corrections/store.js";
import { correctionConditionKey, serializeCorrectionRuleInput } from "../corrections/rule-template.js";
import { hashSessionId } from "../corrections/session-store.js";
import * as sceneRender from "../scenes/render.js";
import { readEmittedSceneIds } from "../scenes/session.js";
import { migrateV11ToV12, migrateV12ToV13, migrateV13ToV14 } from "../storage/migration.js";
import { SQLiteStorage } from "../storage/sqlite.js";
import { initializeCorrectionSchema } from "../storage/correction-schema.js";
import * as transcriptReader from "./transcript-reader.js";

const { memoryPathState } = vi.hoisted(() => ({ memoryPathState: { value: "" } }));

vi.mock("../config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config.js")>();
  return { ...actual, getMemoryPath: () => memoryPathState.value };
});

import { CONTEXT_HOOK_OUTPUT_RESERVE_MS, CONTEXT_HOOK_TIMEOUT_MS, main } from "./context.js";

const scratchRoot = join(process.cwd(), ".tmp", "codex-T11");
const changedEnvironmentKeys = [
  "WASURENAGUSA_CORRECTION_LOOP",
  "WASURENAGUSA_CORRECTION_INJECT",
  "WASURENAGUSA_PRINCIPLES",
  "WASURENAGUSA_GRADUATION",
  "WASURENAGUSA_STRENGTH",
  "WASURENAGUSA_CORRECTION_REINJECT",
  "WASURENAGUSA_CANDIDATE_INJECT",
  "WASURENAGUSA_OWNER_SCOPE_BEHAVIOR",
  "WASURENAGUSA_CORRECTION_COMPLIANCE",
] as const;

async function runContextHook(hookInput: Record<string, unknown>, onWrite?: () => void): Promise<{ status: string; output: string }> {
  Object.defineProperty(process, "stdin", {
    value: Readable.from([Buffer.from(JSON.stringify(hookInput), "utf8")]),
    configurable: true,
  });
  let output = "";
  const stdout = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk.toString();
      onWrite?.();
      callback();
    },
  });
  Object.defineProperty(process, "stdout", { value: stdout, configurable: true });
  return { status: await main(), output };
}

it("テストの既定値で判定役を無効にし、空の場面ファイルのパスを使う", () => {
  expect(process.env.WASURENAGUSA_SCENE_JUDGE).toBe("off");
  const scenesPath = process.env.WASURENAGUSA_SCENES_PATH;
  expect(scenesPath).toBeTruthy();
  expect(existsSync(String(scenesPath))).toBe(false);
});

describe("context.ts: 人間のコードだけのprompt", () => {
  let tempDirectory: string | undefined;
  let priorStdin: PropertyDescriptor | undefined;
  let priorStdout: PropertyDescriptor | undefined;
  let priorEnvironment = new Map<string, string | undefined>();
  let consoleErrorSpy: ReturnType<typeof vi.spyOn> | undefined;
  const stderrLines: string[] = [];

  beforeEach(() => {
    vi.stubEnv("WASURENAGUSA_RULINGS_PATH", join(scratchRoot, "missing-rulings.json"));
  });

  afterEach(() => {
    if (priorStdin) Object.defineProperty(process, "stdin", priorStdin);
    if (priorStdout) Object.defineProperty(process, "stdout", priorStdout);
    for (const [key, value] of priorEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    priorEnvironment.clear();
    vi.unstubAllEnvs();
    memoryPathState.value = "";
    consoleErrorSpy?.mockRestore();
    consoleErrorSpy = undefined;
    stderrLines.length = 0;
    if (tempDirectory) rmSync(tempDirectory, { recursive: true, force: true });
    tempDirectory = undefined;
  });

  it.each(
    (["SessionStart", "UserPromptSubmit", "PreCompact"] as const).flatMap((eventKind) =>
      (["project-root", "override"] as const).map((rulingsSource) => ({ eventKind, rulingsSource })),
    ),
  )("$eventKindで$rulingsSourceの指摘リストを照合し、再注入を省く回のログにも本文一致の除外件数を残す", async ({ eventKind, rulingsSource }) => {
    mkdirSync(scratchRoot, { recursive: true });
    tempDirectory = mkdtempSync(join(scratchRoot, "context-rulings-"));
    const projectRoot = join(tempDirectory, "fixture-project");
    const memoryPath = join(projectRoot, ".wasurenagusa");
    const dbPath = join(memoryPath, "memory.db");
    mkdirSync(join(projectRoot, ".git"), { recursive: true });
    mkdirSync(memoryPath, { recursive: true });
    memoryPathState.value = memoryPath;
    priorEnvironment = new Map(changedEnvironmentKeys.map((key) => [key, process.env[key]]));
    process.env.WASURENAGUSA_CORRECTION_LOOP = "on";
    process.env.WASURENAGUSA_CORRECTION_INJECT = "on";
    for (const key of changedEnvironmentKeys.slice(2)) process.env[key] = "off";
    priorStdin = Object.getOwnPropertyDescriptor(process, "stdin");
    priorStdout = Object.getOwnPropertyDescriptor(process, "stdout");

    const initialStorage = new SQLiteStorage(dbPath);
    initialStorage.initialize(memoryPath);
    initialStorage.close();
    const database = new Database(dbPath);
    initializeCorrectionSchema(database);
    migrateV11ToV12(database);
    migrateV12ToV13(database);
    migrateV13ToV14(database);
    database.close();

    const duplicateText = "おい質問に答えろ";
    const retainedText = "ちゃんと全体設計して。";
    const seedAt = new Date(Date.now() - 60_000).toISOString();
    const seedStorage = new SQLiteStorage(dbPath);
    try {
      seedStorage.runCorrectionTransaction(({ db, save }) => {
        for (const [index, ruleText] of [duplicateText, retainedText].entries()) {
          const eventId = `synthetic-rulings-event-${index}`;
          db.prepare(`
            INSERT INTO owner_correction_events (
              event_id, session_id_hash, source_uuid_hash, human_ordinal, observed_at, available_at,
              source_kind, excerpt, previous_action, action_first_locator_hash, action_last_locator_hash,
              project, scope, raw_text_hash, source_locator_hash, processed_at
            ) VALUES (?, 'synthetic-seed-session', NULL, 1, ?, ?, 'user', ?, 'action_unknown', NULL, NULL,
              'fixture-project', 'general', 'synthetic-raw-hash', ?, ?)
          `).run(eventId, seedAt, seedAt, ruleText, `locator-${index}`, seedAt);
          const bundleKey = `synthetic-ruling-${index}`;
          const memory = save({
            category: "dont",
            title: "合成の確定規則",
            content: ruleText,
            tags: ["synthetic"],
            project: "fixture-project",
            scope: "general",
            intensity: 5,
          });
          db.prepare(`
            INSERT INTO owner_correction_bundles (
              bundle_key, memory_id, rule_text, topic_key, polarity, condition_key, project, scope,
              visibility, status, intensity, occurrence_count, session_count, first_seen_at, last_seen_at,
              expires_at, lifetime_kind, continuation_basis, confirmed_at, version, counterevidence_event_id,
              last_confirmation_asked_at, confirmation_state
            ) VALUES (?, ?, ?, 'verification', 'negative', 'general', 'fixture-project', 'general', 'owner', 'confirmed',
              5, 2, 2, ?, ?, NULL, 'explicit_continuing', 'synthetic-continuation', ?, 1, NULL, NULL, 'none')
          `).run(bundleKey, memory.id, ruleText, seedAt, seedAt, seedAt);
          db.prepare(`
            INSERT INTO owner_correction_versions (
              bundle_key, version, rule_text, body_hash, conditions, condition_key, polarity, visibility,
              status, confirmed_at, expires_at, lifetime_kind, continuation_basis, evidence_event_ids,
              effective_from, change_reason
            ) VALUES (?, 1, ?, 'synthetic-hash', '[]', 'general', 'negative', 'owner', 'confirmed', ?, NULL,
              'explicit_continuing', 'synthetic-continuation', '[]', ?, 'synthetic-fixture')
          `).run(bundleKey, ruleText, seedAt, seedAt);
          db.prepare(`
            INSERT INTO owner_correction_evidence (event_id, bundle_key, source, score, detector_version, conditions, polarity)
            VALUES (?, ?, 'legacy_import', 2, 'fixture-v1', '[]', 'negative')
          `).run(eventId, bundleKey);
        }
      });
    } finally {
      seedStorage.close();
    }
    let rulingsPath: string;
    if (rulingsSource === "override") {
      rulingsPath = join(tempDirectory, "rulings.json");
      process.env.WASURENAGUSA_RULINGS_PATH = rulingsPath;
    } else {
      mkdirSync(join(projectRoot, ".claude", "rulings"), { recursive: true });
      rulingsPath = join(projectRoot, ".claude", "rulings", "rulings.json");
      delete process.env.WASURENAGUSA_RULINGS_PATH;
    }
    writeFileSync(rulingsPath, JSON.stringify({
      rulings: [{ id: "r-synthetic", rule: "合成の回答規則", quotes: [{ date: "2026-10-01", text: duplicateText }], status: "active", scope: "all", project: null }],
      resolved_pendings: [],
    }), "utf8");
    const nestedCwd = join(projectRoot, "nested", "src");
    mkdirSync(nestedCwd, { recursive: true });

    const result = await runContextHook({
      session_id: `synthetic-rulings-session-${eventKind}`,
      cwd: nestedCwd,
      hook_event_name: eventKind,
      source: "startup",
      prompt: "作業を続けて",
    });

    expect(result.status).toBe("emitted");
    expect(result.output).not.toContain(duplicateText);
    expect(result.output).toContain(retainedText);
    let expectedMissingCount = 0;
    const outputDatabase = new Database(dbPath);
    try {
      const injections = outputDatabase.prepare(`
        SELECT bundle_key, body_included, stdout_status FROM owner_correction_injections
        WHERE session_id_hash = ?
      `).all(hashSessionId(`synthetic-rulings-session-${eventKind}`));
      if (eventKind === "UserPromptSubmit") {
        expectedMissingCount = 1;
        expect(injections).toEqual([]);
        const pending = outputDatabase.prepare(`
          SELECT output_bundle_key, output_version, output_callback_succeeded_at
          FROM owner_correction_pending WHERE session_id_hash = ?
        `).all(hashSessionId(`synthetic-rulings-session-${eventKind}`));
        expect(pending).toEqual([{
          output_bundle_key: "synthetic-ruling-1",
          output_version: 1,
          output_callback_succeeded_at: expect.any(String),
        }]);
      } else {
        expect(injections).toEqual([{
          bundle_key: "synthetic-ruling-1", body_included: 1, stdout_status: "emitted",
        }]);
      }
    } finally {
      outputDatabase.close();
    }
    const metricsDirectory = join(memoryPath, "logs", "correction-metrics");
    const logFile = readdirSync(metricsDirectory).find((name) => name.startsWith(`${eventKind}-`) && name.endsWith(".jsonl"));
    if (logFile === undefined) throw new Error("correction metrics log was not written");
    const metrics = readFileSync(join(metricsDirectory, logFile), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(metrics.filter((entry) => entry.k === "sample")).toEqual([
      expect.objectContaining({ rulings_excluded: 1, miss: expectedMissingCount }),
    ]);
    if (eventKind !== "UserPromptSubmit") {
      const repeated = await runContextHook({
        session_id: `synthetic-rulings-session-${eventKind}`,
        cwd: nestedCwd,
        hook_event_name: eventKind,
        source: "startup",
        prompt: "作業を続けて",
      });

      expect(repeated.output).not.toContain(duplicateText);
      expect(repeated.output).not.toContain(retainedText);
      if (eventKind === "PreCompact") expect(repeated.output).toBe("");
      const repeatedMetrics = readFileSync(join(metricsDirectory, logFile), "utf8").trim().split("\n").map((line) => JSON.parse(line));
      expect(repeatedMetrics.filter((entry) => entry.k === "sample")).toEqual([
        expect.objectContaining({ rulings_excluded: 1 }),
        expect.objectContaining({ rulings_excluded: 1 }),
      ]);
    } else {
      for (const hookEventName of ["UserPromptSubmit", "PreCompact"]) {
        const next = await runContextHook({
          session_id: `synthetic-rulings-session-${eventKind}`,
          cwd: nestedCwd,
          hook_event_name: hookEventName,
          prompt: "合成の次の作業を続けて",
        });

        expect(next.status).toBe("emitted");
        expect(next.output).toBe("");
      }
      const database = new Database(dbPath);
      try {
        expect(database.prepare("SELECT * FROM owner_correction_injections WHERE session_id_hash = ?")
          .all(hashSessionId(`synthetic-rulings-session-${eventKind}`))).toEqual([]);
        expect(database.prepare("SELECT matched_event_id FROM owner_correction_pending WHERE output_ledger IS NOT NULL")
          .all()).toEqual([{ matched_event_id: null }]);
      } finally {
        database.close();
      }
    }
  });

  it("抽出結果がnullでも確定済み規則をrestoreとして選び、stdoutへ注入する", async () => {
    mkdirSync(scratchRoot, { recursive: true });
    tempDirectory = mkdtempSync(join(scratchRoot, "context-code-prompt-"));
    const projectRoot = join(tempDirectory, "fixture-project");
    const memoryPath = join(projectRoot, ".wasurenagusa");
    const dbPath = join(memoryPath, "memory.db");
    mkdirSync(join(projectRoot, ".git"), { recursive: true });
    mkdirSync(memoryPath, { recursive: true });
    memoryPathState.value = memoryPath;

    priorEnvironment = new Map(changedEnvironmentKeys.map((key) => [key, process.env[key]]));
    process.env.WASURENAGUSA_CORRECTION_LOOP = "on";
    process.env.WASURENAGUSA_CORRECTION_INJECT = "on";
    process.env.WASURENAGUSA_PRINCIPLES = "shadow";
    process.env.WASURENAGUSA_GRADUATION = "off";
    process.env.WASURENAGUSA_STRENGTH = "off";
    process.env.WASURENAGUSA_CORRECTION_REINJECT = "on";
    process.env.WASURENAGUSA_CANDIDATE_INJECT = "off";
    process.env.WASURENAGUSA_OWNER_SCOPE_BEHAVIOR = "off";
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
      stderrLines.push(args.join(" "));
    });
    priorStdin = Object.getOwnPropertyDescriptor(process, "stdin");
    priorStdout = Object.getOwnPropertyDescriptor(process, "stdout");

    const initialStorage = new SQLiteStorage(dbPath);
    initialStorage.initialize(memoryPath);
    initialStorage.close();
    const database = new Database(dbPath);
    initializeCorrectionSchema(database);
    database.close();

    const seedStorage = new SQLiteStorage(dbPath);
    const project = projectRoot.split("/").at(-1) ?? "fixture-project";
    const ruleText = "質問には常体で回答する";
    seedStorage.runCorrectionTransaction(({ db, save }) => {
      const memory = save({
        category: "dont",
        title: "合成の確定規則",
        content: ruleText,
        tags: ["synthetic"],
        project,
        scope: "general",
        intensity: 5,
      });
      db.prepare(`
        INSERT INTO owner_correction_bundles (
          bundle_key, memory_id, rule_text, topic_key, polarity, condition_key, project, scope,
          visibility, status, intensity, occurrence_count, session_count, first_seen_at, last_seen_at,
          expires_at, lifetime_kind, continuation_basis, confirmed_at, version, counterevidence_event_id,
          last_confirmation_asked_at, confirmation_state
        ) VALUES (?, ?, ?, 'tone', 'negative', 'general', ?, 'general', 'owner', 'confirmed',
          5, 2, 2, ?, ?, NULL, 'explicit_continuing', 'synthetic-continuation', ?, 1, NULL, NULL, 'none')
      `).run(
        "synthetic-confirmed-rule",
        memory.id,
        ruleText,
        project,
        "2026-10-01T00:00:00.000Z",
        "2026-10-01T00:00:00.000Z",
        "2026-10-01T00:00:00.000Z",
      );
      db.prepare(`
        INSERT INTO owner_correction_versions (
          bundle_key, version, rule_text, body_hash, conditions, condition_key, polarity, visibility,
          status, confirmed_at, expires_at, lifetime_kind, continuation_basis, evidence_event_ids,
          effective_from, change_reason
        ) VALUES (?, 1, ?, 'synthetic-hash', '[]', 'general', 'negative', 'owner', 'confirmed', ?, NULL,
          'explicit_continuing', 'synthetic-continuation', '[]', ?, 'synthetic-fixture')
      `).run(
        "synthetic-confirmed-rule",
        ruleText,
        "2026-10-01T00:00:00.000Z",
        "2026-10-01T00:00:00.000Z",
      );
    });

    const prompt = ["```ts", "const value = 1;", "```"].join("\n");
    const hookInput = {
      session_id: "synthetic-code-only-session",
      cwd: projectRoot,
      hook_event_name: "UserPromptSubmit",
      prompt,
    };
    const selection = selectCorrectionInjections(seedStorage, {
      projectRoot,
      project,
      scope: "general",
      query: prompt,
      at: new Date().toISOString(),
      sessionIdHash: hashSessionId(hookInput.session_id),
      compactEpoch: 0,
      humanOrdinal: 1,
      trigger: "prompt",
    });
    expect(selection.rules).toMatchObject([
      { bundleKey: "synthetic-confirmed-rule", delivery: "restore" },
    ]);
    seedStorage.close();
    for (const key of changedEnvironmentKeys.slice(2)) process.env[key] = "true";
    Object.defineProperty(process, "stdin", {
      value: Readable.from([Buffer.from(JSON.stringify(hookInput), "utf8")]),
      configurable: true,
    });
    let stdoutText = "";
    const stdout = new Writable({
      write(chunk, _encoding, callback) {
        stdoutText += chunk.toString();
        callback();
      },
    });
    Object.defineProperty(process, "stdout", { value: stdout, configurable: true });

    expect(await main()).toBe("emitted");
    expect(stdoutText).toContain(ruleText);
    const stderrText = stderrLines.join("\n");
    for (const key of changedEnvironmentKeys.slice(2)) {
      const diagnostic = stderrLines.find((line) => line.includes(key));
      expect(stderrLines.filter((line) => line.includes(key))).toHaveLength(1);
      expect(stderrText).toContain(`${key}=\"true\"`);
      expect(diagnostic).toContain("using off");
    }

    const checkDatabase = new Database(dbPath, { readonly: true });
    try {
      expect(checkDatabase.prepare(`
        SELECT bundle_key, trigger, human_ordinal, stdout_status
        FROM owner_correction_injections
      `).get()).toMatchObject({
        bundle_key: "synthetic-confirmed-rule",
        trigger: "prompt",
        human_ordinal: 1,
        stdout_status: "emitted",
      });
    } finally {
      checkDatabase.close();
    }
  });

  it.each([12, 13])("保存APIが作ったv2確定束をv%s hookで言い直し時だけ再注入する", async (schemaVersion) => {
    tempDirectory = mkdtempSync(join(tmpdir(), `context-reinjection-v${schemaVersion}-`));
    const projectRoot = join(tempDirectory, "fixture-project");
    const memoryPath = join(projectRoot, ".wasurenagusa");
    const dbPath = join(memoryPath, "memory.db");
    mkdirSync(join(projectRoot, ".git"), { recursive: true });
    mkdirSync(memoryPath, { recursive: true });
    memoryPathState.value = memoryPath;
    priorEnvironment = new Map(changedEnvironmentKeys.map((key) => [key, process.env[key]]));
    process.env.WASURENAGUSA_CORRECTION_LOOP = "on";
    process.env.WASURENAGUSA_CORRECTION_INJECT = "on";
    process.env.WASURENAGUSA_PRINCIPLES = "shadow";
    process.env.WASURENAGUSA_GRADUATION = "off";
    process.env.WASURENAGUSA_STRENGTH = "off";
    process.env.WASURENAGUSA_CORRECTION_REINJECT = "on";
    process.env.WASURENAGUSA_CANDIDATE_INJECT = "off";
    process.env.WASURENAGUSA_OWNER_SCOPE_BEHAVIOR = "off";
    process.env.WASURENAGUSA_CORRECTION_COMPLIANCE = "on";
    priorStdin = Object.getOwnPropertyDescriptor(process, "stdin");
    priorStdout = Object.getOwnPropertyDescriptor(process, "stdout");

    const initialStorage = new SQLiteStorage(dbPath);
    initialStorage.initialize(memoryPath);
    initialStorage.close();
    const database = new Database(dbPath);
    initializeCorrectionSchema(database);
    migrateV11ToV12(database);
    if (schemaVersion === 13) migrateV12ToV13(database);
    database.close();

    const project = projectRoot.split("/").at(-1) ?? "fixture-project";
    const seedAt = new Date(Date.now() - 60_000).toISOString();
    const seedText = "だから全文出せって";
    const seedEvent = extractOwnerEvent({
      type: "user",
      origin: { kind: "human" },
      sessionId: "synthetic-correction-seed-session",
      uuid: "synthetic-correction-seed",
      timestamp: seedAt,
      message: { content: seedText },
    });
    if (!seedEvent) throw new Error("synthetic correction seed event was not extracted");
    const candidate = detectOwnerCorrections(seedEvent).find((entry) => entry.source === "utterance_detection");
    if (!candidate?.ruleText) throw new Error("synthetic correction seed bundle was not detected");
    const seedStorage = new SQLiteStorage(dbPath);
    const savedBundle = seedStorage.runCorrectionTransaction(({ db, save }) => {
      db.prepare(`
        INSERT INTO owner_correction_events (
          event_id, session_id_hash, source_uuid_hash, human_ordinal, observed_at, available_at,
          source_kind, excerpt, previous_action, action_first_locator_hash, action_last_locator_hash,
          project, scope, raw_text_hash, source_locator_hash, processed_at
        ) VALUES (?, ?, NULL, 1, ?, ?, 'user', '合成発話', 'action_unknown', NULL, NULL,
          ?, 'general', 'synthetic-raw-hash', ?, ?)
      `).run(
        "synthetic-correction-seed",
        hashSessionId("synthetic-correction-seed-session"),
        seedAt,
        seedAt,
        project,
        "synthetic-seed-locator",
        seedAt,
      );
      return applyCorrectionEvidence({ db, save }, {
        eventId: "synthetic-correction-seed",
        at: seedAt,
        bundleKey: candidate.bundleKey,
        ruleText: candidate.ruleText,
        topicKey: candidate.topicKey,
        polarity: candidate.polarity,
        conditionKey: correctionConditionKey(candidate.ruleInput),
        visibility: "owner",
        decision: "owner_confirmed",
        lifetimeKind: candidate.lifetimeKind,
        continuationBasis: candidate.ruleInput.continuationBasis,
        evidence: {
          source: candidate.source,
          score: candidate.score,
          detectorVersion: "synthetic-detector-v1",
          conditions: serializeCorrectionRuleInput(candidate.ruleInput),
          polarity: candidate.polarity,
        },
      });
    });
    expect(savedBundle.status).toBe("confirmed");
    expect(savedBundle.bundleKey).toMatch(/^oc:v2:[0-9a-f]{64}$/u);
    const seedSelection = selectCorrectionInjections(seedStorage, {
      projectRoot,
      project,
      scope: "general",
      query: "",
      at: new Date().toISOString(),
      sessionIdHash: hashSessionId(`synthetic-reinjection-session-v${schemaVersion}`),
      compactEpoch: 0,
      humanOrdinal: 1,
      trigger: "start",
    });
    expect(seedSelection.rules.map((rule) => rule.bundleKey)).toContain(savedBundle.bundleKey);
    seedStorage.close();

    const sessionId = `synthetic-reinjection-session-v${schemaVersion}`;
    const sessionIdHash = hashSessionId(sessionId);
    const sessionStart = await runContextHook({
      session_id: sessionId,
      cwd: projectRoot,
      hook_event_name: "SessionStart",
      source: "startup",
    });
    expect(sessionStart.status).toBe("emitted");
    expect(sessionStart.output).toContain(candidate.ruleText);

    const sessionDatabase = new Database(dbPath);
    sessionDatabase.prepare(`
      UPDATE owner_correction_sessions SET human_ordinal = 1 WHERE session_id_hash = ?
    `).run(sessionIdHash);
    sessionDatabase.close();

    const corrected = await runContextHook({
      session_id: sessionId,
      cwd: projectRoot,
      hook_event_name: "UserPromptSubmit",
      prompt: "だから全文出せって",
    });
    expect(corrected.output).toContain(candidate.ruleText);

    const afterCorrectionDatabase = new Database(dbPath);
    afterCorrectionDatabase.prepare(`
      UPDATE owner_correction_sessions SET human_ordinal = 2 WHERE session_id_hash = ?
    `).run(sessionIdHash);
    afterCorrectionDatabase.close();

    const unrelated = await runContextHook({
      session_id: sessionId,
      cwd: projectRoot,
      hook_event_name: "UserPromptSubmit",
      prompt: "文書の保存場所は？",
    });
    expect(unrelated.output).not.toContain(candidate.ruleText);
  });
});

describe("context.ts: 発言への場面の注意", () => {
  const existingRule = "gcloud の実行先を確認する";
  const sceneNote = "本番の作業は承認を確認する";
  const sceneText = `場面の注意（今回関係）\n[GCP・デプロイ]\n- ${sceneNote}`;
  let projectRoot: string;
  let memoryPath: string;
  let dbPath: string;
  let stdin: PropertyDescriptor;
  let stdout: PropertyDescriptor;

  beforeEach(() => {
    stdin = Object.getOwnPropertyDescriptor(process, "stdin")!;
    stdout = Object.getOwnPropertyDescriptor(process, "stdout")!;
    mkdirSync(scratchRoot, { recursive: true });
    projectRoot = mkdtempSync(join(scratchRoot, "context-scenes-"));
    mkdirSync(join(projectRoot, ".git"));
    memoryPath = join(projectRoot, ".wasurenagusa");
    memoryPathState.value = memoryPath;
    dbPath = join(memoryPath, "memory.db");
    const storage = new SQLiteStorage(dbPath);
    storage.initialize(memoryPath);
    storage.close();
    for (const key of changedEnvironmentKeys) vi.stubEnv(key, "off");
    vi.stubEnv("WASURENAGUSA_SCENES_PATH", "");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE", "off");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_URL", "");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_TIMEOUT_MS", "");
    vi.stubEnv("WASURENAGUSA_SCENE_THRESHOLD", "");
  });

  afterEach(() => {
    Object.defineProperty(process, "stdin", stdin);
    Object.defineProperty(process, "stdout", stdout);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    memoryPathState.value = "";
    rmSync(projectRoot, { recursive: true, force: true });
  });

  function writeScene(notes: string[] = [sceneNote], keywords: string[] = ["gcloud"]): void {
    writeFileSync(join(memoryPath, "scenes.json"), JSON.stringify({ version: 1, scenes: [{
      id: "gcp-deploy", title: "GCP・デプロイ", applies: "GCPへデプロイする", keywords, notes,
    }] }));
  }

  function prompt(sessionId: string, text: string = "```sh\ngcloud deploy\n```") {
    return runContextHook({ session_id: sessionId, cwd: projectRoot, hook_event_name: "UserPromptSubmit", prompt: text });
  }

  function seedExistingRule(): void {
    vi.stubEnv("WASURENAGUSA_CORRECTION_LOOP", "on");
    vi.stubEnv("WASURENAGUSA_CORRECTION_INJECT", "on");
    vi.stubEnv("WASURENAGUSA_RULINGS_PATH", join(projectRoot, "missing-rulings.json"));
    const database = new Database(dbPath);
    initializeCorrectionSchema(database);
    database.close();
    const storage = new SQLiteStorage(dbPath);
    recordExplicitRule(storage, { rule: existingRule, scene: "gcloud", project: projectRoot.split("/").at(-1) });
    storage.close();
  }

  function readLedger(sessionId: string): unknown[] {
    const database = new Database(dbPath, { readonly: true });
    try {
      return database.prepare(`
        SELECT bundle_key, version, output_order, body_hash, output_hash, token_estimate, body_included, stdout_status
        FROM owner_correction_injections WHERE session_id_hash = ?
      `).all(hashSessionId(sessionId));
    } finally {
      database.close();
    }
  }

  function readSceneLog(): string {
    const logDir = join(memoryPath, "logs");
    const log = readdirSync(logDir).find((name) => name.startsWith("scene-judge-"));
    return readFileSync(join(logDir, log!), "utf8").trim();
  }

  it("指摘の本文とledgerを保って、場面の注意だけを後ろに足す", async () => {
    seedExistingRule();
    const control = await prompt("without-scenes");
    expect(control.status).toBe("emitted");
    expect(control.output).toContain(existingRule);

    writeScene([existingRule, sceneNote]);
    const combined = await prompt("with-scenes");
    expect(combined).toEqual({ status: "emitted", output: `${control.output}\n\n${sceneText}` });

    const controlEntries = readLedger("without-scenes");
    expect(controlEntries).toHaveLength(1);
    expect(readLedger("with-scenes")).toEqual(controlEntries);

    writeFileSync(join(memoryPath, "scenes.json"), "{");
    expect(await prompt("broken-scenes")).toEqual(control);

    writeScene();
    vi.spyOn(sceneRender, "renderScenes").mockImplementationOnce(() => { throw new Error("synthetic scene failure"); });
    expect(await prompt("failed-scene-render")).toEqual(control);
  });

  it.each([
    { label: "残り時間があれば判定を待ってstdoutとログに残す", expired: false },
    { label: "残り時間がなければ判定を中断して終了する", expired: true },
  ])("本体の例外後、$label", async ({ expired }) => {
    seedExistingRule();
    writeScene([sceneNote], ["関係しない語"]);
    const sessionId = "failed-context";
    const transcriptPath = join(projectRoot, "transcript.jsonl");
    writeFileSync(transcriptPath, "");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE", "jev");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_API_KEY", randomUUID());
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_TIMEOUT_MS", "3000");
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    let requestStarted!: (signal: AbortSignal) => void;
    const request = new Promise<AbortSignal>((resolve) => { requestStarted = resolve; });
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation((_url, options) => new Promise((resolve) => {
      requestStarted(options?.signal as AbortSignal);
      if (!expired) setImmediate(() => resolve(Response.json({ answers: { "gcp-deploy": { noul: 1 } } })));
    })));
    vi.spyOn(transcriptReader, "readTranscriptDelta").mockImplementationOnce(async () => {
      await request;
      if (expired) clock += CONTEXT_HOOK_TIMEOUT_MS - CONTEXT_HOOK_OUTPUT_RESERVE_MS - 500;
      throw new Error("synthetic transcript failure");
    });

    const privatePrompt = "gcloud を使う架空の依頼本文";
    const result = await runContextHook({
      session_id: sessionId, cwd: projectRoot, hook_event_name: "UserPromptSubmit",
      prompt: privatePrompt, transcript_path: transcriptPath,
    });
    expect(result.status).toBe("failed");
    const log = readSceneLog();
    if (expired) {
      expect(result.output).toBe("");
      expect((await request).aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      expect(JSON.parse(log).emittedSceneIds).toEqual([]);
    } else {
      expect(result.output).toBe(sceneText);
      expect(JSON.parse(log)).toMatchObject({ kind: "prompt", route: "judge", sessionId, transcriptPath, emittedSceneIds: ["gcp-deploy"] });
      expect(log).not.toContain(privatePrompt);
    }
  });

  it("保存先の無い発言hookは場面の注意だけを出す", async () => {
    writeScene();
    vi.stubEnv("WASURENAGUSA_SCENES_PATH", join(memoryPath, "scenes.json"));
    const missingStore = join(projectRoot, "missing-store");
    memoryPathState.value = missingStore;
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await prompt("uninitialized-project")).toEqual({ status: "failed", output: sceneText });
    expect(existsSync(missingStore)).toBe(false);
  });

  it("stdoutが成功しstatusがtimeoutでも場面を出し済みに記録する", async () => {
    writeScene();
    const sessionId = "written-at-deadline";
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await runContextHook({
      session_id: sessionId, cwd: projectRoot, hook_event_name: "UserPromptSubmit", prompt: "gcloud deploy",
    }, () => { clock += CONTEXT_HOOK_TIMEOUT_MS - CONTEXT_HOOK_OUTPUT_RESERVE_MS; });

    expect(result).toEqual({ status: "timeout", output: sceneText });
    expect(JSON.parse(readSceneLog()).emittedSceneIds).toEqual(["gcp-deploy"]);
    expect(await readEmittedSceneIds(memoryPath, sessionId)).toEqual(new Set(["gcp-deploy"]));
    expect((await prompt(sessionId)).output).toBe("");
  });

  it.each([
    { name: "判定が100msで返り、指摘の処理に1500msかかる", correctionDelayMs: 1500, judgeResponds: true },
    { name: "判定が返らず、指摘の処理が締切に近づく", correctionDelayMs: 2900, judgeResponds: false },
  ])("$name 場合も指摘の出力とledgerを保つ", async ({ correctionDelayMs, judgeResponds }) => {
    seedExistingRule();
    const control = await prompt("control");
    expect(control.status).toBe("emitted");
    expect(control.output).toContain(existingRule);
    const controlEntries = readLedger("control");
    expect(controlEntries).toHaveLength(1);

    if (judgeResponds) {
      writeScene([sceneNote], ["関係しない語"]);
    } else {
      writeScene();
    }
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE", "jev");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_API_KEY", randomUUID());
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_TIMEOUT_MS", "3000");
    const readTranscriptDelta = transcriptReader.readTranscriptDelta;
    const transcriptPath = join(projectRoot, "transcript.jsonl");
    writeFileSync(transcriptPath, "");
    const completionOrder: string[] = [];
    vi.spyOn(transcriptReader, "readTranscriptDelta").mockImplementationOnce(async (...args) => {
      const delta = await readTranscriptDelta(...args);
      await delay(correctionDelayMs);
      completionOrder.push("correction");
      return delta;
    });
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (_url, options) => {
      if (judgeResponds) {
        await delay(100);
        completionOrder.push("judge");
        return new Response('{"model":"jev-latest","answers":{"gcp-deploy":{"noul":1}}}');
      }
      return new Promise<Response>((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("synthetic judge abort")), { once: true });
      });
    });
    vi.stubGlobal("fetch", fetchFn);
    const combined = await runContextHook({
      session_id: "timed-scenes", cwd: projectRoot, hook_event_name: "UserPromptSubmit",
      prompt: "```sh\ngcloud deploy\n```", transcript_path: transcriptPath,
    });

    if (judgeResponds) {
      expect(completionOrder).toEqual(["judge", "correction"]);
      expect(combined).toEqual({ status: "emitted", output: `${control.output}\n\n${sceneText}` });
    } else {
      expect(combined).toEqual(control);
      expect(fetchFn.mock.calls[0][1]?.signal?.aborted).toBe(true);
    }
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(readLedger("timed-scenes")).toEqual(controlEntries);
  });

  it("指摘を無効にしても場面を出し、同じセッションではPreCompact・SessionStartまで繰り返さない", async () => {
    writeScene();
    const sessionId = "repeat-scene";
    expect(await prompt(sessionId)).toEqual({ status: "emitted", output: sceneText });
    expect((await prompt(sessionId)).output).toBe("");
    expect((await prompt("different-session")).output).toBe(sceneText);
    for (const hookEventName of ["PreCompact", "SessionStart"]) {
      const reset = await runContextHook({ session_id: sessionId, cwd: projectRoot, hook_event_name: hookEventName });
      expect(reset.status).toBe("emitted");
      expect(reset.output).not.toContain(sceneText);
      expect((await prompt(sessionId)).output).toBe(sceneText);
      expect((await prompt(sessionId)).output).toBe("");
    }
  });

  it("自動の発言は判定役に送らず、場面を出した記録も作らない", async () => {
    writeScene();
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE", "jev");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_API_KEY", randomUUID());
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response('{"model":"jev-latest","answers":{"gcp-deploy":{"noul":1}}}'));
    vi.stubGlobal("fetch", fetchFn);

    expect((await prompt("automated-scene", "keep-alive: gcloud")).output).toBe("");
    expect(fetchFn).not.toHaveBeenCalled();
    expect((await prompt("automated-scene")).output).toBe(sceneText);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("発言ログに生のセッションIDと transcript の場所、今回より前に出した場面だけを残す", async () => {
    const sessionId = "Review: synthetic session";
    const transcriptPath = join(projectRoot, "synthetic-session.jsonl");
    writeFileSync(transcriptPath, "");
    const input = { session_id: sessionId, cwd: projectRoot, transcript_path: transcriptPath, hook_event_name: "UserPromptSubmit" };
    const privatePrompt = "gcloud を使う架空の依頼本文";
    const logDir = join(memoryPath, "logs");
    expect((await runContextHook({ ...input, prompt: "keep-alive: gcloud" })).output).toBe("");
    expect(existsSync(logDir)).toBe(false);
    expect((await runContextHook({ ...input, prompt: privatePrompt })).output).toBe("");
    writeScene();
    expect((await runContextHook({ ...input, prompt: privatePrompt })).output).toBe(sceneText);
    expect((await runContextHook({ ...input, prompt: privatePrompt })).output).toBe("");

    const logName = readdirSync(logDir).find((entry) => entry.startsWith("scene-judge-"))!;
    const contents = readFileSync(join(logDir, logName), "utf8");
    const rows = contents.trim().split("\n").map((line) => JSON.parse(line));
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row).toMatchObject({ kind: "prompt", sessionId, transcriptPath });
    expect(rows.map(({ emittedSceneIds, alreadyEmittedSceneIds }) => [emittedSceneIds, alreadyEmittedSceneIds])).toEqual([
      [[], []], [["gcp-deploy"], []], [[], ["gcp-deploy"]],
    ]);
    expect(contents).not.toContain(privatePrompt);
  });

  it("出力用の時間と500msを除いた残りが150msなら語の照合に戻る", async () => {
    writeScene();
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE", "jev");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_API_KEY", randomUUID());
    const fetchFn = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchFn);
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const openHookStorage = SQLiteStorage.openExistingForHook.bind(SQLiteStorage);
    vi.spyOn(SQLiteStorage, "openExistingForHook").mockImplementationOnce((...args) => {
      clock += CONTEXT_HOOK_TIMEOUT_MS - CONTEXT_HOOK_OUTPUT_RESERVE_MS - 500 - 150;
      return openHookStorage(...args);
    });

    expect(await prompt("near-deadline")).toEqual({ status: "emitted", output: sceneText });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("判定役が応答しない実時間の待機を打ち切り、締切内に注意を出して記録する", async () => {
    writeScene();
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE", "jev");
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_API_KEY", randomUUID());
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_TIMEOUT_MS", "180");
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(() => new Promise(() => {}));
    vi.stubGlobal("fetch", fetchFn);

    const startedAt = performance.now();
    expect(await prompt("judge-timeout")).toEqual({ status: "emitted", output: sceneText });
    const elapsedMs = performance.now() - startedAt;
    expect(elapsedMs).toBeGreaterThanOrEqual(175);
    expect(elapsedMs).toBeLessThan(CONTEXT_HOOK_TIMEOUT_MS - CONTEXT_HOOK_OUTPUT_RESERVE_MS);
    expect(fetchFn).toHaveBeenCalledTimes(1);

    const logDir = join(memoryPath, "logs");
    const logs = readdirSync(logDir).filter((entry) => entry.startsWith("scene-judge-"));
    expect(logs).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(logDir, logs[0]), "utf8"))).toMatchObject({
      kind: "prompt", route: "fallback", askedSceneCount: 1, emittedSceneIds: ["gcp-deploy"],
    });
  });
});
