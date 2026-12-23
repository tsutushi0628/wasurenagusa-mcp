import { describe, expect, it } from "vitest";

import { EXPLICIT_MIN_RELEVANCE, explicitQueryTerms, scoreExplicitRules, type ExplicitRuleDocument } from "./explicit.js";

const commonRules: ExplicitRuleDocument[] = Array.from({ length: 40 }, (_, index) => ({
  scene: `合成の場面${index}`,
  rule: `合成の決まり${index}。確認してから報告する`,
}));
const rareRule: ExplicitRuleDocument = { scene: "請求書の宛名を直すとき", rule: "請求書の宛名は登記の表記に合わせる" };
const documents = [...commonRules, rareRule];

function selectedRules(query: string): ExplicitRuleDocument[] {
  const scores = scoreExplicitRules(query, documents);
  return documents.filter((_, index) => scores[index] >= EXPLICIT_MIN_RELEVANCE);
}

describe("明示規則と発言の近さ", () => {
  it("多くの決まりに出る語が重なっただけでは出さない", () => {
    expect(selectedRules("在庫の数を確認して報告して")).toEqual([]);
  });

  it("その決まりにしか無い語が重なれば出す", () => {
    expect(selectedRules("請求書の宛名を確認して")).toEqual([rareRule]);
  });

  it("過去の原文に珍しい語があれば出す", () => {
    const withExcerpt = { scene: "合成の場面", rule: "合成の決まり", excerpts: "旅費精算の締切が違う" };
    const [score] = scoreExplicitRules("旅費精算の締切はいつ", [withExcerpt, ...commonRules]);

    expect(score).toBeGreaterThanOrEqual(EXPLICIT_MIN_RELEVANCE);
  });

  it("内容語が1つだけの発言は照合しない", () => {
    expect(selectedRules("請求書どうなった")).toEqual([]);
  });

  it("英語の機能語を照合語にしない", () => {
    expect(explicitQueryTerms("ANDとFORの条件").map(({ term }) => term)).toEqual(["条件"]);
  });
});
