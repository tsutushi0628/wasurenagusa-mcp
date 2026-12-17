#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { config, getCliMemoryDirectory } from "../config.js";
import { readCorrectionFeatureModes } from "../corrections/environment-mode.js";
import {
  createCorrectionGraduationProposal,
  emptyCorrectionGraduationCounts,
  type CorrectionGraduationCounts,
  type GraduationMode,
} from "../corrections/graduation.js";
import { loadScenesStrict, type Scene } from "../scenes/store.js";
import { CORRECTION_PRINCIPLES_SCHEMA_VERSION } from "../storage/correction-schema.js";
import { getSchemaVersion } from "../storage/schema.js";
import { SQLiteStorage } from "../storage/sqlite.js";
import { isMainModule, reportCliFailure } from "../utils/cli-entry.js";
import { findProjectRoot } from "../utils/projectRoot.js";

export interface GraduationExportArguments {
  outputPath?: string;
}

export interface GraduationExportResult extends CorrectionGraduationCounts {
  mode: GraduationMode;
  status: "disabled" | "schema_unavailable" | "written";
  skippedReason?: "correction_loop_off" | "feature_off";
  generatedAt?: string;
  outputPath?: string;
}

export function parseGraduationExportArguments(args: string[]): GraduationExportArguments {
  let outputPath: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument !== "--out") throw new Error("unsupported graduation-export argument");
    if (outputPath !== undefined) throw new Error("--out cannot be repeated");
    if (index + 1 >= args.length || args[index + 1].startsWith("--") || args[index + 1] === "") {
      throw new Error("--out requires one path");
    }
    outputPath = args[index + 1];
    index += 1;
  }
  return outputPath === undefined ? {} : { outputPath };
}

function findPackageRoot(startPath: string): string {
  let currentPath = resolve(startPath);
  while (true) {
    if (existsSync(join(currentPath, "package.json"))) return currentPath;
    const parentPath = dirname(currentPath);
    if (parentPath === currentPath) throw new Error("graduation-export package root was not found");
    currentPath = parentPath;
  }
}

function readSourceHead(packageRoot: string): string {
  return execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: packageRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function readSchemaVersion(storage: SQLiteStorage): number {
  return storage.runCorrectionTransaction(({ db }) => getSchemaVersion(db as unknown as Database.Database));
}

export async function runGraduationExportCli(args: string[] = process.argv.slice(2)): Promise<GraduationExportResult> {
  const parsedArgs = parseGraduationExportArguments(args);
  const featureModes = readCorrectionFeatureModes();
  const mode = featureModes.graduation;
  if (featureModes.correctionLoop === "off" || mode === "off") {
    let skippedReason: GraduationExportResult["skippedReason"] = "feature_off";
    if (featureModes.correctionLoop === "off") skippedReason = "correction_loop_off";
    return {
      mode,
      status: "disabled",
      skippedReason,
      ...emptyCorrectionGraduationCounts(),
    };
  }

  const packageRoot = findPackageRoot(dirname(fileURLToPath(import.meta.url)));
  const memoryPath = getCliMemoryDirectory(findProjectRoot(process.cwd()));
  const dbPath = resolve(memoryPath, config.sqliteFile);
  if (!existsSync(dbPath)) throw new Error("graduation-export memory store does not exist");

  const storage = SQLiteStorage.openExistingForHook(dbPath, { mode: "correction" });
  try {
    if (readSchemaVersion(storage) < CORRECTION_PRINCIPLES_SCHEMA_VERSION) {
      return { mode, status: "schema_unavailable", ...emptyCorrectionGraduationCounts() };
    }
    let scenes: Scene[] | undefined = [];
    if (mode === "on") {
      scenes = await loadScenesStrict(memoryPath);
      if (scenes === undefined) {
        process.stderr.write("graduation-export: scenes file is unreadable; graduation records were left unchanged\n");
      } else if (process.env.WASURENAGUSA_SCENE_JUDGE !== "jev") {
        // 判定役が動かないとき、keywords の無い場面は一度も選ばれない。
        // そういう場面に載った指摘を卒業させると、どこからも出なくなるので数に入れない。
        scenes = scenes.filter(({ keywords }) => keywords.length > 0);
      }
    }
    const generatedAt = new Date().toISOString();
    let outputPath = join(memoryPath, "reports", "graduation", `proposal-${generatedAt.slice(0, 10)}.json`);
    if (parsedArgs.outputPath !== undefined) outputPath = resolve(parsedArgs.outputPath);
    mkdirSync(dirname(outputPath), { recursive: true });
    const result = createCorrectionGraduationProposal(storage, {
      at: generatedAt,
      sourceHead: readSourceHead(packageRoot),
      scenes,
    }, (generatedProposal) => {
      writeFileSync(outputPath, `${JSON.stringify(generatedProposal, null, 2)}\n`, "utf8");
    });
    if (result === null) return { mode, status: "schema_unavailable", ...emptyCorrectionGraduationCounts() };
    const { proposal, ...counts } = result;
    return {
      mode,
      status: "written",
      generatedAt: proposal.generated_at,
      outputPath,
      ...counts,
    };
  } finally {
    storage.close();
  }
}

if (isMainModule(import.meta.url)) {
  try {
    const result = await runGraduationExportCli();
    process.stdout.write(`${JSON.stringify({
      mode: result.mode,
      status: result.status,
      skipped_reason: result.skippedReason,
      generated_at: result.generatedAt,
      candidateCount: result.candidateCount,
      graduatedCount: result.graduatedCount,
      newlyGraduated: result.newlyGraduated,
      revoked: result.revoked,
      skipped: result.skipped,
    })}\n`);
  } catch (error) {
    reportCliFailure("graduation-export", error);
  }
}
