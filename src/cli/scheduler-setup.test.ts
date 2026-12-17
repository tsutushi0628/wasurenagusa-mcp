import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execSync } from "child_process";
import * as schedulerFs from "fs";
import * as schedulerOs from "os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildAbstractionPlistXml,
  buildArchivePlistXml,
  buildGraduationPlistXml,
  buildSceneFeedbackCrontabEntry,
  buildSceneFeedbackPlistXml,
  buildStrengthPlistXml,
  main,
  resolveCodexBinaryPath,
  writeAbstractionPlist,
} from "./scheduler-setup";

vi.mock("child_process", () => ({ execSync: vi.fn() }));
vi.mock("os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("os")>();
  return { ...actual, homedir: vi.fn(actual.homedir), platform: vi.fn(actual.platform) };
});
vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  return { ...actual, existsSync: vi.fn(actual.existsSync) };
});

describe("会話記録アーカイブのlaunchd設定", () => {
  it("1日1回、プロジェクト内でarchiveスクリプトを実行する", () => {
    const plist = buildArchivePlistXml(
      "/usr/bin/node",
      "/project/scripts/maintenance/archive-transcripts.mjs",
      "/project/.wasurenagusa/scheduler/logs/archive-transcripts.log",
    );

    expect(plist).toContain("com.wasurenagusa.archive-transcripts");
    expect(plist).toContain("<integer>3</integer>");
    expect(plist).toContain("<key>Minute</key>\n    <integer>0</integer>");
    expect(plist).toContain("/project/scripts/maintenance/archive-transcripts.mjs");
    expect(plist).toContain("<string>--all</string>");
    expect(plist).toContain("<key>WorkingDirectory</key>\n  <string>/project</string>");
  });

  it("installerのcwdではなくarchive scriptのpackage rootをWorkingDirectoryにする", () => {
    const plist = buildArchivePlistXml(
      "/usr/bin/node",
      "/installed/package/scripts/maintenance/archive-transcripts.mjs",
      "/scheduler/archive-transcripts.log",
    );

    expect(plist).toContain("<key>WorkingDirectory</key>\n  <string>/installed/package</string>");
    expect(plist).not.toContain("/installer/cwd");
  });

  it("plistのパスに含むXML予約文字をescapeする", () => {
    const plist = buildArchivePlistXml(
      "/usr/bin/node",
      "/project/a&b/scripts/maintenance/archive-transcripts.mjs",
      "/tmp/archive.log",
    );
    expect(plist).toContain("/project/a&amp;b/scripts/maintenance/archive-transcripts.mjs");
    expect(plist).toContain("<string>/project/a&amp;b</string>");
  });

  it("強度ジョブを毎日04時にパッケージ内で実行する", () => {
    const plist = buildStrengthPlistXml(
      "/usr/bin/node",
      "/installed/package/dist/cli/strength-job.js",
      "/scheduler/strength-job.log",
    );

    expect(plist).toContain("com.wasurenagusa.correction-strength");
    expect(plist).toContain("/installed/package/dist/cli/strength-job.js");
    expect(plist).toContain("<key>ProgramArguments</key>\n  <array>\n    <string>/usr/bin/node</string>\n    <string>/installed/package/dist/cli/strength-job.js</string>\n  </array>");
    expect(plist).toContain("<key>Hour</key>\n    <integer>4</integer>");
    expect(plist).toContain("<key>Minute</key>\n    <integer>0</integer>");
    expect(plist).toContain("<key>WorkingDirectory</key>\n  <string>/installed/package</string>");
    expect(plist).not.toContain("WASURENAGUSA_STRENGTH");
  });

  it("抽象化ジョブに絶対パス・HOME・PATH・枠コマンドを渡して毎日05時に実行する", () => {
    const plist = buildAbstractionPlistXml(
      "/usr/bin/node",
      "/installed/package/dist/cli/abstract-principles.js",
      "/scheduler/abstraction.log",
      "/opt/codex/bin/codex",
      "/projects/firebase-kit/.claude/hooks/scripts/codex-quota.py",
      "/fixture/home",
      "/opt/codex/bin:/usr/bin",
    );

    expect(plist).toContain("com.wasurenagusa.correction-abstraction");
    expect(plist).toContain("/opt/codex/bin/codex");
    expect(plist).toContain("<key>ProgramArguments</key>\n  <array>\n    <string>/usr/bin/node</string>\n    <string>/installed/package/dist/cli/abstract-principles.js</string>\n  </array>");
    expect(plist).toContain("<key>Hour</key>\n    <integer>5</integer>");
    expect(plist).toContain("<key>WASURENAGUSA_CODEX_QUOTA_CMD</key>");
    expect(plist).toContain("/projects/firebase-kit/.claude/hooks/scripts/codex-quota.py");
    expect(plist).toContain("<key>HOME</key>\n    <string>/fixture/home</string>");
    expect(plist).toContain("<key>PATH</key>\n    <string>/opt/codex/bin:/usr/bin</string>");
    expect(plist).not.toContain("WASURENAGUSA_PRINCIPLES");
    expect(plist).not.toContain("WASURENAGUSA_CORRECTION_LOOP");
    expect(plist).not.toContain("auth.json");
  });

  it("卒業提案CLIを引数なしで毎日06時に起動する", () => {
    const jevImportCommand = "python3 /projects/firebase-kit/.claude/hooks/scripts/extract-jev-knowledge.py";
    const jevImportOutputPath = "/projects/firebase-kit/.claude/hooks/jev-knowledge.graduated.json";
    const plist = buildGraduationPlistXml(
      "/usr/bin/node",
      "/installed/package/dist/cli/graduation-export.js",
      "/scheduler/graduation-export.log",
      jevImportCommand,
      jevImportOutputPath,
    );

    expect(plist).toContain("com.wasurenagusa.correction-graduation");
    expect(plist).toContain(
      "<key>ProgramArguments</key>\n  <array>\n    <string>/usr/bin/node</string>\n    <string>/installed/package/dist/cli/graduation-export.js</string>\n  </array>",
    );
    expect(plist).toContain("<key>Hour</key>\n    <integer>6</integer>");
    expect(plist).toContain("<key>Minute</key>\n    <integer>0</integer>");
    expect(plist).toContain("<key>WASURENAGUSA_JEV_IMPORT_CMD</key>");
    expect(plist).toContain(`<string>${jevImportCommand}</string>`);
    expect(plist).toContain("<key>WASURENAGUSA_JEV_IMPORT_OUT</key>");
    expect(plist).toContain(`<string>${jevImportOutputPath}</string>`);
    expect(plist).not.toContain("WASURENAGUSA_GRADUATION");
  });

  it("既設plistを再設置すると、夜間切替を固定しない内容へ置き換える", async () => {
    const directory = mkdtempSync(join(tmpdir(), "scheduler-setup-test-"));
    const plistPath = join(directory, "abstraction.plist");
    writeFileSync(plistPath, "<key>WASURENAGUSA_PRINCIPLES</key><string>shadow</string>");

    try {
      await writeAbstractionPlist(plistPath, {
        nodePath: "/usr/bin/node",
        scriptPath: "/installed/package/dist/cli/abstract-principles.js",
        logPath: "/scheduler/abstraction.log",
        codexPath: "/opt/codex/bin/codex",
        quotaCommand: "/hooks/codex-quota.py",
        homePath: "/fixture/home",
        pathValue: "/opt/codex/bin:/usr/bin",
      });

      const installedPlist = readFileSync(plistPath, "utf8");
      expect(installedPlist).toContain("com.wasurenagusa.correction-abstraction");
      expect(installedPlist).not.toContain("WASURENAGUSA_PRINCIPLES");
      expect(installedPlist).not.toContain("WASURENAGUSA_CORRECTION_LOOP");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("Codex実行ファイルは絶対パスで解決し、見つからない設定を拒否する", () => {
    expect(resolveCodexBinaryPath({ WASURENAGUSA_CODEX_BIN: process.execPath })).toBe(process.execPath);
    expect(() => resolveCodexBinaryPath({ WASURENAGUSA_CODEX_BIN: "codex", PATH: "" })).toThrow();
    expect(() => resolveCodexBinaryPath({ WASURENAGUSA_CODEX_BIN: "/missing/codex", PATH: "" })).toThrow();
  });
});

describe("場面の夜間集計のスケジュール", () => {
  let homePath: string;
  let output: string;

  beforeEach(() => {
    schedulerFs.mkdirSync(".tmp", { recursive: true });
    homePath = mkdtempSync(resolve(".tmp", "scene-scheduler-"));
    output = "";
    vi.mocked(execSync).mockReset();
    vi.stubEnv("WASURENAGUSA_CODEX_BIN", process.execPath);
    vi.stubEnv("WASURENAGUSA_SCENE_JUDGE_API_KEY", "synthetic-scheduler-key");
    vi.mocked(schedulerOs.homedir).mockReturnValue(homePath);
    const existsSync = vi.mocked(schedulerFs.existsSync).getMockImplementation()!;
    vi.mocked(schedulerFs.existsSync).mockImplementation((path) =>
      String(path).endsWith(".js") || String(path).endsWith("archive-transcripts.mjs") || existsSync(path),
    );
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { output += String(chunk); return true; });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(schedulerOs.homedir).mockReset();
    vi.mocked(schedulerOs.platform).mockReset();
    vi.mocked(schedulerFs.existsSync).mockReset();
    vi.unstubAllEnvs();
    rmSync(homePath, { recursive: true, force: true });
  });

  it("06:30に --days 1 で起動するplistとcron行を生成する", () => {
    const scriptPath = "/installed/a&b/dist/cli/scene-feedback.js";
    const logPath = "/scheduler/a b/scene-feedback.log";
    const plist = buildSceneFeedbackPlistXml("/usr/bin/node", scriptPath, logPath);
    expect(plist).toContain("<string>com.wasurenagusa.scene-feedback</string>");
    expect(plist).toContain("<string>/installed/a&amp;b/dist/cli/scene-feedback.js</string>\n    <string>--days</string>\n    <string>1</string>");
    expect(plist).toContain("<key>WorkingDirectory</key>\n  <string>/installed/a&amp;b</string>");
    expect(plist).toContain("<key>Hour</key>\n    <integer>6</integer>\n    <key>Minute</key>\n    <integer>30</integer>");
    expect(plist).toContain("<key>StandardOutPath</key>\n  <string>/scheduler/a b/scene-feedback.log</string>");
    expect(plist).toContain("<key>StandardErrorPath</key>\n  <string>/scheduler/a b/scene-feedback.log</string>");
    expect(buildSceneFeedbackCrontabEntry("/usr/bin/node", scriptPath, logPath)).toBe(
      "30 6 * * * '/usr/bin/node' '/installed/a&b/dist/cli/scene-feedback.js' --days 1 >> '/scheduler/a b/scene-feedback.log' 2>&1 # wasurenagusa-scene-feedback",
    );
    expect(plist).not.toContain("synthetic-scheduler-key");
  });

  it("macOSでは既設plistを置換し、load、状態表示、unloadと解除の対象にする", async () => {
    vi.mocked(schedulerOs.platform).mockReturnValue("darwin");
    const plistPath = join(homePath, "Library", "LaunchAgents", "com.wasurenagusa.scene-feedback.plist");
    schedulerFs.mkdirSync(join(homePath, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(plistPath, "previous installation");

    await main("install");
    expect(readFileSync(plistPath, "utf8")).toContain("<integer>30</integer>");
    expect(execSync).toHaveBeenCalledWith(`launchctl unload "${plistPath}"`, { stdio: "ignore" });
    expect(execSync).toHaveBeenCalledWith(`launchctl load "${plistPath}"`);
    expect(output).toContain("Strength schedule: Daily at 04:00");
    expect(output).toContain("Scene feedback schedule: Daily at 06:30");
    output = "";

    await main("status");
    expect(output).toContain(`scene-feedback status: INSTALLED (${plistPath})`);
    vi.mocked(execSync).mockClear();
    await main("uninstall");
    expect(execSync).toHaveBeenCalledWith(`launchctl unload "${plistPath}"`, { stdio: "ignore" });
    expect(schedulerFs.existsSync(plistPath)).toBe(false);
  });

  it("Linuxではcronマーカーで置換、状態表示、解除を行い、無関係なcron行を保つ", async () => {
    vi.mocked(schedulerOs.platform).mockReturnValue("linux");
    const unrelated = "2 1 * * * /usr/bin/true";
    let crontab = `${unrelated}\n45 3 * * * old # wasurenagusa-scene-feedback\n`;
    vi.mocked(execSync).mockImplementation((command, options) => {
      if (command === "crontab -l 2>/dev/null") return crontab;
      if (command === "crontab -" && typeof options?.input === "string") {
        crontab = options.input;
        return "";
      }
      throw new Error("unexpected mock command");
    });

    await main("status");
    expect(output).toContain("scene-feedback status: INSTALLED");
    expect(output).toContain("Scene feedback schedule: Daily at 06:30 (crontab)");
    await main("install");
    expect(crontab.split("\n").filter((line) => line.endsWith("# wasurenagusa-scene-feedback"))).toEqual([
      expect.stringMatching(/^30 6 \* \* \* .+scene-feedback\.js' --days 1 >> .+scene-feedback\.log' 2>&1 # wasurenagusa-scene-feedback$/u),
    ]);
    expect(crontab).toContain(unrelated);
    expect(crontab).toMatch(/^0 4 \* \* \* .+strength-job\.js .+ # wasurenagusa-correction-strength$/mu);
    expect(crontab).not.toContain("synthetic-scheduler-key");
    await main("uninstall");
    expect(crontab.trim()).toBe(unrelated);
  });
});
