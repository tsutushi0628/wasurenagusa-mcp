/**
 * 注入ビルダ（design.md「注入ビルダ」節・タスク4.2）。
 *
 * 開始時に差し込むのは、承認済み（approved かつ有効期限内）の確定原則だけ。
 * 記憶の題名の一覧は載せない（読まれずに毎回場所を取るため。2026-12-23 オーナー指示）。
 * 記憶は、要るときに memory_search / memory_get_detail で引く。
 *
 * 取得に失敗したときは全文で埋め合わせず、skipped に理由を積んで返す（呼び出し側が警告を出す）。
 */
import type { SQLiteStorage } from "../storage/sqlite.js";
import {
  DEFAULT_INJECTION_TOKEN_BUDGET,
  enforceInjectionTokenBudget,
  estimateTokens,
} from "./budget.js";

export interface InjectionBuildResult {
  /** バジェット適用後の注入本文（承認済み原則だけで構成） */
  text: string;
  /** 注入本文の概算トークン数 */
  tokenCount: number;
  /** バジェット超過により末尾が切り詰められたか */
  truncated: boolean;
  /**
   * 素材欠損・切り詰めの理由ラベル一覧。
   * 空でない場合、呼び出し側はfail-loud警告（stderr・可観測性カウンタ）を出すこと。
   * 空でも「注入対象が0件だった」自体は正常系（新規プロジェクト等）でありうる。
   */
  skipped: string[];
}

/**
 * 承認済み確定原則から、トークンバジェット以下の注入本文を構成する。
 * 全文（記憶本文・dont本文全件等）を注入するコード経路をここに作らない。
 */
export function buildInjection(
  storage: SQLiteStorage,
  budgetTokens: number = DEFAULT_INJECTION_TOKEN_BUDGET,
  now: Date = new Date(),
): InjectionBuildResult {
  const skipped: string[] = [];

  // 承認済み確定原則（approved かつ valid_until 未到来のみ。未承認・失効は構造的に含まれない）
  let principles: Array<{ id: string; text: string }> = [];
  try {
    principles = storage.getInjectablePrinciples(now);
  } catch (error) {
    console.error("[injection] 確定原則の取得に失敗:", error);
    skipped.push("principles-error");
  }
  let bodyText = "";
  if (principles.length > 0) {
    bodyText = "### 確定原則\n" + principles.map((p) => `- ${p.text} (${p.id})`).join("\n");
  }

  const budgetResult = enforceInjectionTokenBudget(bodyText, budgetTokens);
  if (budgetResult.truncated) {
    skipped.push(`budget-truncated:${budgetResult.omittedTokens}`);
  }

  return {
    text: budgetResult.text,
    tokenCount: estimateTokens(budgetResult.text),
    truncated: budgetResult.truncated,
    skipped,
  };
}
