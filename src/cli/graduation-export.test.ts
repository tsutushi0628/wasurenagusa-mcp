import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordExplicitRule, renderRulesForSubagent } from "../corrections/explicit.js";
import * as graduation from "../corrections/graduation.js";
import { initializeCorrectionSchema } from "../storage/correction-schema.js";
import { migrateV11ToV12, migrateV12ToV13 } from "../storage/migration.js";
import { SQLiteStorage } from "../storage/sqlite.js";
import { parseGraduationExportArguments, runGraduationExportCli } from "./graduation-export.js";

const RECORDED_AT = "2026-10-01T00:00:00.000Z";
const scene = { id: "verification", title: "照合", applies: "照合作業", keywords: ["照合"], notes: ["照合結果を記録する"] };

describe("graduation export CLI", () => {
  let tempDir: string;
  let memoryPath: string;
  let outputPath: string;
  let previousMode: string | undefined;
  let previousLoopMode: string | undefined;
  let previousMemoryPath: string | undefined;
  let previousImportCommand: string | undefined;
  let previousImportOutput: string | undefined;

  beforeEach(() => {
    previousMode = process.env.WASURENAGUSA_GRADUATION;
    previousLoopMode = process.env.WASURENAGUSA_CORRECTION_LOOP;
    previousMemoryPath = process.env.WASURENAGUSA_MEMORY_PATH;
    previousImportCommand = process.env.WASURENAGUSA_JEV_IMPORT_CMD;
    previousImportOutput = process.env.WASURENAGUSA_JEV_IMPORT_OUT;
    process.env.WASURENAGUSA_CORRECTION_LOOP = "on";
    tempDir = mkdtempSync(join(tmpdir(), "graduation-export-cli-"));
    memoryPath = join(tempDir, "memory");
    outputPath = join(tempDir, "proposal.json");
    const initialStorage = new SQLiteStorage(join(memoryPath, "memory.db"));
    initialStorage.initialize();
    initialStorage.close();
    const db = new Database(join(memoryPath, "memory.db"));
    initializeCorrectionSchema(db);
    migrateV11ToV12(db);
    db.close();
    process.env.WASURENAGUSA_MEMORY_PATH = memoryPath;
    vi.stubEnv("WASURENAGUSA_SCENES_PATH", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(tempDir, { recursive: true, force: true });
    if (previousMode === undefined) delete process.env.WASURENAGUSA_GRADUATION;
    else process.env.WASURENAGUSA_GRADUATION = previousMode;
    if (previousLoopMode === undefined) delete process.env.WASURENAGUSA_CORRECTION_LOOP;
    else process.env.WASURENAGUSA_CORRECTION_LOOP = previousLoopMode;
    if (previousMemoryPath === undefined) delete process.env.WASURENAGUSA_MEMORY_PATH;
    else process.env.WASURENAGUSA_MEMORY_PATH = previousMemoryPath;
    if (previousImportCommand === undefined) delete process.env.WASURENAGUSA_JEV_IMPORT_CMD;
    else process.env.WASURENAGUSA_JEV_IMPORT_CMD = previousImportCommand;
    if (previousImportOutput === undefined) delete process.env.WASURENAGUSA_JEV_IMPORT_OUT;
    else process.env.WASURENAGUSA_JEV_IMPORT_OUT = previousImportOutput;
  });

  function migrateToV13(): void {
    const db = new Database(join(memoryPath, "memory.db"));
    migrateV12ToV13(db);
    db.close();
  }

  function recordRule(rule: string): string {
    const storage = SQLiteStorage.openExistingForHook(join(memoryPath, "memory.db"), { mode: "correction" });
    try {
      return recordExplicitRule(storage, { rule, scene: scene.applies, quote: "合成のオーナー原文", at: RECORDED_AT }).bundleKey;
    } finally {
      storage.close();
    }
  }

  function runChild(args: string[] = []) {
    const env: NodeJS.ProcessEnv = { ...process.env, WASURENAGUSA_GRADUATION: "on" };
    delete env.MEMORY_DIR;
    return spawnSync(process.execPath, [
      "--no-warnings", "--loader", "ts-node/esm", "src/cli/graduation-export.ts", ...args,
    ], { cwd: resolve("."), env, encoding: "utf8" });
  }

  function readGraduations(): unknown[] {
    const db = new Database(join(memoryPath, "memory.db"), { readonly: true });
    const rows = db.prepare("SELECT bundle_key, revoked_at FROM owner_correction_graduations ORDER BY bundle_key").all();
    db.close();
    return rows;
  }

  it("accepts one output path and rejects unsupported arguments", () => {
    expect(parseGraduationExportArguments(["--out", outputPath])).toEqual({ outputPath });
    expect(() => parseGraduationExportArguments(["--out"])).toThrow("--out requires one path");
    expect(() => parseGraduationExportArguments(["--out", outputPath, "--out", outputPath]))
      .toThrow("--out cannot be repeated");
    expect(() => parseGraduationExportArguments(["--unknown"])).toThrow("unsupported graduation-export argument");
  });

  it("defaults to off and writes no file", async () => {
    delete process.env.WASURENAGUSA_GRADUATION;

    const result = await runGraduationExportCli(["--out", outputPath]);

    expect(result).toMatchObject({
      mode: "off", status: "disabled", candidateCount: 0, graduatedCount: 0, newlyGraduated: 0, revoked: 0,
    });
    expect(existsSync(outputPath)).toBe(false);
  });

  it("does nothing to a schema v12 database when enabled", async () => {
    process.env.WASURENAGUSA_GRADUATION = "on";

    const result = await runGraduationExportCli(["--out", outputPath]);

    expect(result).toMatchObject({ mode: "on", status: "schema_unavailable", candidateCount: 0, graduatedCount: 0 });
    expect(existsSync(outputPath)).toBe(false);
    const db = new Database(join(memoryPath, "memory.db"), { readonly: true });
    const version = db.prepare("SELECT MAX(version) AS version FROM schema_version").get() as { version: number };
    expect(version.version).toBe(12);
    db.close();
  });

  it("offは有効な卒業があっても記録を変えず提案を書かない", async () => {
    process.env.WASURENAGUSA_GRADUATION = "off";
    migrateToV13();
    const activeKey = recordRule("照合結果を記録する");
    const db = new Database(join(memoryPath, "memory.db"));
    db.prepare("INSERT INTO owner_correction_graduations (bundle_key, graduated_at, proposal_hash) VALUES (?, ?, ?)")
      .run(activeKey, "2026-09-30T00:00:00.000Z", "synthetic-hash");
    db.close();

    expect(await runGraduationExportCli(["--out", outputPath])).toMatchObject({
      mode: "off", status: "disabled", candidateCount: 0, newlyGraduated: 0, revoked: 0,
    });
    expect(existsSync(outputPath)).toBe(false);
    expect(readGraduations()).toEqual([{ bundle_key: activeKey, revoked_at: null }]);
  });

  it("取込の環境変数が設定されていても取込プロセスを起動しない", async () => {
    process.env.WASURENAGUSA_GRADUATION = "on";
    migrateToV13();
    const importerPath = join(tempDir, "synthetic-jev-import.cjs");
    const markerPath = join(tempDir, "importer-started");
    writeFileSync(importerPath, 'require("node:fs").writeFileSync(require("node:path").join(__dirname, "importer-started"), "");');
    process.env.WASURENAGUSA_JEV_IMPORT_CMD = `${process.execPath} ${importerPath}`;
    process.env.WASURENAGUSA_JEV_IMPORT_OUT = join(tempDir, "jev-knowledge.graduated.json");

    const result = await runGraduationExportCli(["--out", outputPath]);

    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(process.env.WASURENAGUSA_JEV_IMPORT_OUT)).toBe(false);
    expect(result).toMatchObject({ mode: "on", status: "written", candidateCount: 0, graduatedCount: 0 });
    expect(result).not.toHaveProperty("importStatus");
    expect(readGraduations()).toEqual([]);
  });

  it("壊れた3束を理由別に数え、有効な束を提案して終了コード0を返す", () => {
    process.env.WASURENAGUSA_GRADUATION = "on";
    migrateToV13();

    const validText = "照合結果を記録する";
    const unsafeText = "https://synthetic.invalid/private を転記する";
    const invalidText = "処理結果を添える";
    const unsupportedText = "入出力を比較する";
    const validKey = recordRule(validText);
    const unsafeKey = recordRule(unsafeText);
    const invalidKey = recordRule(invalidText);
    const unsupportedKey = recordRule(unsupportedText);
    const db = new Database(join(memoryPath, "memory.db"));
    db.prepare("UPDATE owner_correction_versions SET conditions = ? WHERE bundle_key = ?").run("{", invalidKey);
    db.prepare("UPDATE owner_correction_bundles SET topic_key = ? WHERE bundle_key = ?").run("unsupported-test-topic", unsupportedKey);
    db.close();
    writeFileSync(join(memoryPath, "scenes.json"), JSON.stringify({
      version: 1, scenes: [{ ...scene, covers: [validKey, unsafeKey, invalidKey, unsupportedKey] }],
    }));

    const result = runChild(["--out", outputPath]);

    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout.trimEnd().split("\n")).toHaveLength(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      mode: "on", status: "written", candidateCount: 1, graduatedCount: 1, newlyGraduated: 1, revoked: 0,
      skipped: { unsupported_topic: 1, invalid_conditions: 1, unsafe_text: 1, other: 0 },
    });
    for (const value of [validKey, unsafeKey, invalidKey, unsupportedKey, validText, unsafeText, invalidText, unsupportedText, "合成のオーナー原文"]) {
      expect(result.stdout).not.toContain(value);
    }
    expect(JSON.parse(readFileSync(outputPath, "utf8")).principles).toMatchObject([{ principle_key: validKey }]);
    expect(readGraduations()).toEqual([{ bundle_key: validKey, revoked_at: null }]);
  });

  it("場面のファイルが壊れている夜は、卒業の記録を変えずstderrに1行出す", () => {
    process.env.WASURENAGUSA_GRADUATION = "on";
    migrateToV13();
    const key = recordRule("照合結果を記録する");
    const scenesPath = join(memoryPath, "scenes.json");
    writeFileSync(scenesPath, JSON.stringify({ version: 1, scenes: [{ ...scene, covers: [key] }] }));
    expect(JSON.parse(runChild(["--out", outputPath]).stdout)).toMatchObject({ graduatedCount: 1, newlyGraduated: 1 });

    writeFileSync(scenesPath, "{ \"version\": 1, \"scenes\": [");
    const broken = runChild(["--out", outputPath]);

    expect(broken.status).toBe(0);
    expect(broken.stderr.trimEnd().split("\n")).toEqual(["graduation-export: scenes file is unreadable; graduation records were left unchanged"]);
    expect(JSON.parse(broken.stdout)).toMatchObject({ graduatedCount: 1, newlyGraduated: 0, revoked: 0 });
    expect(readGraduations()).toEqual([{ bundle_key: key, revoked_at: null }]);
  });

  it("判定役が動かないとき、keywordsの無い場面に載った指摘は卒業させない", () => {
    process.env.WASURENAGUSA_GRADUATION = "on";
    migrateToV13();
    const key = recordRule("照合結果を記録する");
    const { keywords: _keywords, ...sceneWithoutKeywords } = scene;
    writeFileSync(join(memoryPath, "scenes.json"), JSON.stringify({ version: 1, scenes: [{ ...sceneWithoutKeywords, covers: [key] }] }));

    expect(JSON.parse(runChild(["--out", outputPath]).stdout)).toMatchObject({ candidateCount: 1, graduatedCount: 0, newlyGraduated: 0 });
    expect(readGraduations()).toEqual([]);
  });

  it.each(["coversなし", "scenes.jsonなし"])("%sでは卒業せず関連する指摘を出し続ける", async (input) => {
    process.env.WASURENAGUSA_GRADUATION = "on";
    migrateToV13();
    const rule = "照合結果を記録する";
    recordRule(rule);
    if (input === "coversなし") {
      writeFileSync(join(memoryPath, "scenes.json"), JSON.stringify({ version: 1, scenes: [scene] }));
    }

    const result = await runGraduationExportCli(["--out", outputPath]);

    expect(result).toMatchObject({
      mode: "on", status: "written", candidateCount: 1, graduatedCount: 0, newlyGraduated: 0, revoked: 0,
    });
    expect(readGraduations()).toEqual([]);
    const storage = SQLiteStorage.openExistingForHook(join(memoryPath, "memory.db"), { mode: "correction" });
    try {
      expect(renderRulesForSubagent(storage, { project: "fixture-project", query: rule })).toContain(rule);
    } finally {
      storage.close();
    }
  });

  it("shadowは提案だけを書き、卒業の追加も取り消しもしない", async () => {
    process.env.WASURENAGUSA_GRADUATION = "shadow";
    migrateToV13();
    const activeKey = recordRule("照合結果を記録する");
    const coveredKey = recordRule("実行ログを保存する");
    const db = new Database(join(memoryPath, "memory.db"));
    db.prepare("INSERT INTO owner_correction_graduations (bundle_key, graduated_at, proposal_hash) VALUES (?, ?, ?)")
      .run(activeKey, "2026-09-30T00:00:00.000Z", "synthetic-hash");
    db.close();
    writeFileSync(join(memoryPath, "scenes.json"), JSON.stringify({
      version: 1, scenes: [{ ...scene, covers: [coveredKey] }],
    }));

    const result = await runGraduationExportCli(["--out", outputPath]);

    expect(result).toMatchObject({
      mode: "shadow", status: "written", candidateCount: 2, graduatedCount: 1, newlyGraduated: 0, revoked: 0,
    });
    expect(existsSync(outputPath)).toBe(true);
    expect(readGraduations()).toEqual([{ bundle_key: activeKey, revoked_at: null }]);
  });

  it.each([{ types: [] }, { types: ["a07"] }])("提案の型指定をそのまま書き出す: $types", async ({ types }) => {
    process.env.WASURENAGUSA_GRADUATION = "shadow";
    migrateToV13();
    const proposal: graduation.CorrectionGraduationProposal = {
      schema: 1,
      generated_at: "2026-10-08T00:00:00.000Z",
      source_head: "a".repeat(40),
      principles: [{
        principle_key: `oc:v2:${"5".repeat(64)}`,
        rule_text: "合成規則を検証する",
        topic_key: "verification",
        delivery: "scene",
        triggers: ["検証"],
        exclude_patterns: [],
        types,
        evidence: { sessions: 1, days: 1, injected_sessions: 1, failures_after_injection: 0, violations: 0 },
      }],
    };
    const proposalSpy = vi.spyOn(graduation, "createCorrectionGraduationProposal")
      .mockImplementation((_storage, _options, writeProposal) => {
        if (writeProposal === undefined) throw new Error("synthetic proposal writer is required");
        writeProposal(proposal);
        return {
          proposal, candidateCount: 1, graduatedCount: 0, newlyGraduated: 0, revoked: 0,
          skipped: { unsupported_topic: 0, invalid_conditions: 0, unsafe_text: 0, other: 0 },
        };
      });
    try {
      const result = await runGraduationExportCli(["--out", outputPath]);
      const exported: graduation.CorrectionGraduationProposal = JSON.parse(readFileSync(outputPath, "utf8"));

      expect(result).toMatchObject({ mode: "shadow", status: "written", candidateCount: 1 });
      expect(exported.principles[0].types).toEqual(types);
    } finally {
      proposalSpy.mockRestore();
    }
  });

  it("WASURENAGUSA_MEMORY_PATHだけを指定した子CLIが保存先のmemory.dbを開く", () => {
    const result = runChild();

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      mode: "on",
      status: "schema_unavailable",
      candidateCount: 0,
      graduatedCount: 0,
    });
  });
});
