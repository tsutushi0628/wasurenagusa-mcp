import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { renderScenes } from "./render.js";
import type { Scene } from "./store.js";

const first: Scene = { id: "a", title: "最初の場面", applies: "確認するとき", keywords: [], notes: ["結果を照合"], enabled: true };

describe("renderScenes", () => {
  it("既にある注意をNFKC・空白・行頭の箇条書き記号を除いて照合する", () => {
    const scenes = [
      { ...first, notes: ["ABCを確認", "結果を照合"] },
      { ...first, id: "b", title: "重複する場面", notes: ["ABCを確認", "結果を照合"] },
      { ...first, id: "c", title: "別の場面", notes: ["作業先を照合"] },
    ];
    expect(renderScenes(scenes, ["　－ ＡＢＣを確認　"])).toEqual({
      text: "場面の注意（今回関係）\n[最初の場面]\n- 結果を照合\n[別の場面]\n- 作業先を照合",
      emittedSceneIds: ["a", "c"],
    });
  });

  it("行頭に箇条書き記号がある注意はそのまま出す", () => {
    expect(renderScenes([{ ...first, notes: ["- 作業先を照合", "結果を照合"] }], [])).toEqual({
      text: "場面の注意（今回関係）\n[最初の場面]\n- 作業先を照合\n- 結果を照合",
      emittedSceneIds: ["a"],
    });
  });

  it("同じ注意を含む出力へ何度足しても、新しい注意は出ない", () => {
    fc.assert(fc.property(fc.string({ unit: "grapheme", minLength: 1, maxLength: 24 }), (value) => {
      const note = `結果=${value.replace(/[\r\n\u2028\u2029]/gu, " ")}`.trimEnd();
      const scenes = [{ ...first, notes: [note] }];
      const firstOutput = renderScenes(scenes, []);
      expect(firstOutput.emittedSceneIds).toEqual(["a"]);
      expect(renderScenes(scenes, firstOutput.text.split("\n"))).toEqual({ text: "", emittedSceneIds: [] });
    }));
  });
});
