import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearEmittedScenes, readEmittedSceneIds, recordEmittedScenes } from "./session.js";

describe("scene session", () => {
  let memoryPath: string;

  beforeEach(() => {
    mkdirSync(".tmp", { recursive: true });
    memoryPath = mkdtempSync(join(".tmp", "scene-session-"));
  });

  afterEach(() => {
    rmSync(memoryPath, { recursive: true, force: true });
  });

  it("セッション別のSHA-256名のJSONに記録し、そのセッションだけ消す", async () => {
    const session = "../session";
    const hash = createHash("sha256").update(session).digest("hex");
    const path = join(memoryPath, "tmp", "scene-emitted", `${hash}.json`);
    await recordEmittedScenes(memoryPath, session, ["a"]);
    await recordEmittedScenes(memoryPath, "other", ["b"]);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(["a"]);
    expect(await readEmittedSceneIds(memoryPath, session)).toEqual(new Set(["a"]));

    await clearEmittedScenes(memoryPath, session);
    expect(await readEmittedSceneIds(memoryPath, session)).toEqual(new Set());
    expect(await readEmittedSceneIds(memoryPath, "other")).toEqual(new Set(["b"]));
  });

  it("同じIDを何度書いても記録内容が同じで、追加したIDを全て読み戻せる", async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.string({ minLength: 1, maxLength: 8 }), { maxLength: 8 }), async (ids) => {
      await clearEmittedScenes(memoryPath, "session");
      await recordEmittedScenes(memoryPath, "session", ids);
      await recordEmittedScenes(memoryPath, "session", [...ids].reverse());
      expect(await readEmittedSceneIds(memoryPath, "session")).toEqual(new Set(ids));
    }));
  });

  it("読み書きや消去に失敗した場合は処理を続けられる", async () => {
    writeFileSync(join(memoryPath, "tmp"), "directory unavailable");
    expect(await readEmittedSceneIds(memoryPath, "session")).toEqual(new Set());
    await expect(recordEmittedScenes(memoryPath, "session", ["a"])).resolves.toBeUndefined();
    await expect(clearEmittedScenes(memoryPath, "session")).resolves.toBeUndefined();
  });
});
