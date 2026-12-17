#!/usr/bin/env node
import { getCliMemoryDirectory } from "../config.js";
import { runSceneFeedback } from "../scenes/feedback.js";
import { isMainModule } from "../utils/cli-entry.js";
import { findProjectRoot } from "../utils/projectRoot.js";

const USAGE = "usage: wasurenagusa-scene-feedback [--days 1] [--dry-run]\n";

function parseArguments(args: readonly string[]): { days: number; dryRun: boolean } | undefined {
  let days: number | undefined;
  let dryRun = false;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--days" && days === undefined) {
      days = Number(args[index + 1]);
      if (!Number.isSafeInteger(days) || days < 1) return undefined;
      index += 1;
    } else if (args[index] === "--dry-run" && !dryRun) {
      dryRun = true;
    } else {
      return undefined;
    }
  }
  if (days === undefined) days = 1;
  return { days, dryRun };
}

export async function main(args: string[] = process.argv.slice(2)): Promise<number> {
  const options = parseArguments(args);
  if (!options) {
    process.stderr.write(USAGE);
    return 2;
  }
  try {
    const memoryPath = getCliMemoryDirectory(findProjectRoot(process.cwd()));
    const result = await runSceneFeedback(memoryPath, options.days, options.dryRun, new Date());
    if (options.dryRun) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      const { period, sessionsSeen, unreadableSessions, counts, regressionCasesAdded } = result;
      process.stdout.write(`${JSON.stringify({ period, sessionsSeen, unreadableSessions, counts, regressionCasesAdded })}\n`);
    }
    return 0;
  } catch {
    process.stderr.write("[scene-feedback] 実行失敗\n");
    return 1;
  }
}

if (isMainModule(import.meta.url)) {
  main().then((code) => { process.exitCode = code; });
}
