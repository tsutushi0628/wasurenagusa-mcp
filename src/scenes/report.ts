import { join } from "node:path";
import { generateJstDatePart } from "../utils/operation-logger.js";
import { listSceneFiles, readSceneJson, sceneRecord, SCENE_FEEDBACK_DIRECTORY } from "./files.js";
import { readSceneSelections } from "./log.js";
import { DAY_MS, startOfJstDay } from "./period.js";
import { loadScenes } from "./store.js";

const WEEK_MS = 7 * DAY_MS;

interface WeeklySceneCounts {
  shown: number;
  not_shown: number;
  shown_not_followed: number;
}

interface SceneReport {
  weeks: string[];
  scenes: Array<{ sceneId: string; title: string; weeks: WeeklySceneCounts[] }>;
  totals: Array<{ no_scene: number; unjudged: number }>;
}

export async function buildSceneReport(memoryPath: string, weekCount: number, now: Date): Promise<SceneReport> {
  const weekday = new Date(generateJstDatePart(now)).getUTCDay();
  const currentMonday = startOfJstDay(now) - (weekday + 6) % 7 * DAY_MS;
  const since = currentMonday - (weekCount - 1) * WEEK_MS;
  const until = now.getTime();
  if (!Number.isFinite(new Date(since).getTime())) throw new Error("Invalid scene-report period");

  const weeks = Array.from({ length: weekCount }, (_, index) => generateJstDatePart(new Date(since + index * WEEK_MS)));
  const totals = weeks.map(() => ({ no_scene: 0, unjudged: 0 }));
  const countsByScene = new Map<string, WeeklySceneCounts[]>();
  const count = (sceneId: string, week: number, kind: keyof WeeklySceneCounts) => {
    let counts = countsByScene.get(sceneId);
    if (!counts) {
      counts = weeks.map(() => ({ shown: 0, not_shown: 0, shown_not_followed: 0 }));
      countsByScene.set(sceneId, counts);
    }
    counts[week][kind] += 1;
  };
  for await (const row of readSceneSelections(memoryPath, since, until)) {
    if (row.kind !== "prompt" || row.sessionId === undefined) continue;
    const week = Math.floor((row.at - since) / WEEK_MS);
    for (const sceneId of new Set(row.emittedSceneIds)) count(sceneId, week, "shown");
  }

  const directory = join(memoryPath, SCENE_FEEDBACK_DIRECTORY);
  const seenCorrections = new Set<string>();
  for (const filename of (await listSceneFiles(directory)).sort().reverse()) {
    if (!filename.endsWith(".json")) continue;
    const report = sceneRecord(await readSceneJson(join(directory, filename)));
    if (!Array.isArray(report?.corrections)) continue;
    for (const value of report.corrections) {
      const row = sceneRecord(value);
      if (!row || typeof row.at !== "string" || typeof row.sessionId !== "string" || typeof row.rule !== "string") continue;
      const at = Date.parse(row.at);
      if (!Number.isFinite(at) || at < since || at >= until) continue;
      const key = JSON.stringify([at, row.sessionId, row.rule]);
      if (seenCorrections.has(key)) continue;
      const week = Math.floor((at - since) / WEEK_MS);
      if (row.kind === "no_scene" || row.kind === "unjudged") {
        totals[week][row.kind] += 1;
      } else if ((row.kind === "not_shown" || row.kind === "shown_not_followed") && typeof row.sceneId === "string") {
        count(row.sceneId, week, row.kind);
      } else {
        continue;
      }
      seenCorrections.add(key);
    }
  }

  const titles = new Map((await loadScenes(memoryPath)).map(({ id, title }) => [id, title]));
  const scenes = [...countsByScene].sort(([left], [right]) => left.localeCompare(right)).map(([sceneId, weeks]) => {
    let title = titles.get(sceneId);
    if (title === undefined) title = sceneId;
    return { sceneId, title, weeks };
  });
  return { weeks, scenes, totals };
}

export function formatSceneReport(report: SceneReport): string {
  const heading = ["場面", ...report.weeks];
  const separator = heading.map(() => "---");
  const rows = report.scenes.map(({ title, weeks }) => [
    title.replaceAll("|", "\\|"), ...weeks.map(({ shown, not_shown, shown_not_followed }) => `${shown}/${not_shown}/${shown_not_followed}`),
  ]);
  const totals = ["no_scene / unjudged", ...report.totals.map(({ no_scene, unjudged }) => `${no_scene}/${unjudged}`)];
  const table = [heading, separator, ...rows, totals].map((row) => `| ${row.join(" | ")} |`);
  return ["出した回数 / not_shown / shown_not_followed", ...table, ""].join("\n");
}
