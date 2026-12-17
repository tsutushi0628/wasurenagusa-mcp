import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { Scene } from "../scenes/store.js";
import { CORRECTION_PRINCIPLES_SCHEMA_VERSION } from "../storage/correction-schema.js";
import { getSchemaVersion } from "../storage/schema.js";
import type { SQLiteStorage } from "../storage/sqlite.js";
import { hasCorrectionComplianceCheckerForPrinciple, tableExists } from "./compliance.js";
import { readEnvironmentMode, type CorrectionGraduationMode } from "./environment-mode.js";
import { EXPLICIT_TOPIC_KEY } from "./explicit.js";
import { parseCorrectionRuleInput } from "./rule-template.js";
import { getStrengthBaseIntensity } from "./strength.js";

const PRINCIPLE_PREFIX = "pr:v1:";
const TOPIC_TRIGGERS: Record<string, readonly string[]> = {
  tone: ["口調", "文体", "敬体", "常体", "敬語"],
  response_policy: ["質問", "回答", "返答", "待機"],
  document_delivery: ["文書", "文章", "本文", "全文", "提示", "文案", "報告", "資料"],
  expression_policy: ["言葉", "用語", "略号", "略語", "比喩"],
  summary_constraints: ["要約", "字数", "文字数", "長さ"],
  design_components: ["デザイン", "部品", "フォント", "css"],
  verification: ["検証", "確認", "出典", "原本"],
  delegation_roles: ["設計", "実装", "作業", "委譲"],
  storage_location: ["保存", "配置", "一時", "成果物"],
  model_routing: ["モデル", "経路", "担当", "利用枠"],
  unknown: [],
  principle: [],
};
const RULE_TEXT_GENERIC_WORDS = [
  "毎回", "出力", "確認", "仕組み", "応答", "回答", "使用", "作業", "必要", "場合",
  "規則", "原則", "ルール", "適用", "方法", "内容", "条件", "対象", "処理", "対応",
  "作成", "実行", "利用", "提供", "記載", "共通", "全員",
] as const;
const GENERIC_TRIGGERS: ReadonlySet<string> = new Set([
  "ある", "いる", "お願い", "お願いする", "これ", "ください", "こと", "する", "した", "して", "できる",
  "それ", "ため", "なる", "もの", "作業", "対応", "内容", "方法", "情報", "確認", "質問", "回答",
  "返答", "必要", "問題", "場合", "今回", "利用", "実装", "設計", "検討", "設定", "結果", "処理",
  "状況", "対象", "入力", "出力", "提供", "担当", "資料", "報告", "要求", "一般", "全部", "全て", "すべて",
  "データ",
]);
const RULE_TEXT_GENERIC_WORD_PATTERN = new RegExp(RULE_TEXT_GENERIC_WORDS.join("|"), "gu");
const RULE_TEXT_WORD_PATTERN = /[A-Za-z0-9]+|[\p{Script=Katakana}ー]+|[\p{Script=Han}々〆ヶ]+/gu;
const NEGATIVE_EXCLUSION_MARKERS = ["ただし", "例外", "以外", "を除く"] as const;
const SECRET_VALUE = /(?:\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{20,}\b|\bsk-[A-Za-z0-9]{20,}\b|\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_-]{20,}\b|\bBearer\s+\S+|-----BEGIN(?: [A-Z]+)? PRIVATE KEY-----|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b)/iu;
const PATH_VALUE = /(?:^|[\s"'(])(?:\/|~\/|\.\.?\/|[A-Za-z]:[\\/])[^\s"')]+|\b[\p{L}\p{N}_.-]+[\\/][\p{L}\p{N}_.\\/-]+|\.[A-Za-z0-9_-]{1,12}(?:\s|$)/u;
const UNSAFE_PROPOSAL_TEXT = /[\u0000-\u001f\u007f]|https?:\/\/|\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/iu;

export type GraduationMode = CorrectionGraduationMode;
export type GraduationDelivery = "scene" | "always";

export interface CorrectionGraduationEvidence {
  sessions: number;
  days: number;
  injected_sessions: number;
  failures_after_injection: number;
  violations: number;
}

export interface CorrectionGraduationEntry {
  principle_key: string;
  rule_text: string;
  topic_key: string;
  delivery: GraduationDelivery;
  triggers: string[];
  exclude_patterns: string[];
  types: string[];
  evidence: CorrectionGraduationEvidence;
}

export interface CorrectionGraduationProposal {
  schema: 1;
  generated_at: string;
  source_head: string;
  principles: CorrectionGraduationEntry[];
}

export interface CorrectionGraduationProposalOptions {
  at: string;
  sourceHead: string;
  scenes?: readonly Scene[];
}

export type CorrectionGraduationProposalWriter = (proposal: CorrectionGraduationProposal) => void;

interface GraduationSkipCounts {
  unsupported_topic: number;
  invalid_conditions: number;
  unsafe_text: number;
  other: number;
}

export interface CorrectionGraduationCounts {
  candidateCount: number;
  graduatedCount: number;
  newlyGraduated: number;
  revoked: number;
  skipped: GraduationSkipCounts;
}

interface CorrectionGraduationResult extends CorrectionGraduationCounts {
  proposal: CorrectionGraduationProposal;
}

class GraduationEntryError extends Error {
  constructor(readonly reason: keyof GraduationSkipCounts) {
    super(reason);
  }
}

export function emptyCorrectionGraduationCounts(): CorrectionGraduationCounts {
  return {
    candidateCount: 0,
    graduatedCount: 0,
    newlyGraduated: 0,
    revoked: 0,
    skipped: { unsupported_topic: 0, invalid_conditions: 0, unsafe_text: 0, other: 0 },
  };
}

interface GraduationBundleRow {
  bundle_key: string;
  memory_id: string | null;
  rule_text: string;
  topic_key: string;
  visibility: "owner" | "project";
  status: "candidate" | "confirmed" | "expired" | "rejected" | "disputed";
  intensity: number;
  lifetime_kind: "explicit_continuing" | "inferred" | "task" | "routing";
  confirmed_at: string | null;
  expires_at: string | null;
}

interface GraduationSourceRow {
  bundle_key: string;
  rule_text: string;
  topic_key: string;
  conditions: string;
  polarity: "positive" | "negative";
}

interface BundleEvidenceMetrics {
  sessions: number;
  days: number;
}

interface GraduationHistoryRow {
  bundle_key: string;
  graduated_at: string;
  revoked_at: string | null;
  revoke_reason: string | null;
}

// 場面との紐づけが外れただけの取り消しは、紐づけ直せばまた卒業できる（場面ファイルの書き損じや
// 一時的な読み取り失敗を取り返しのつくものにする）。新しい根拠による取り消しは再卒業させない。
const REGRADUATABLE_REVOKE_REASONS = new Set(["scene_unlinked", "jev_import_replaced"]);

function readRegraduationBlockedKeys(history: readonly GraduationHistoryRow[]): Set<string> {
  const blocked = new Set<string>();
  for (const row of history) {
    if (row.revoked_at === null) continue;
    if (row.revoke_reason === null || !REGRADUATABLE_REVOKE_REASONS.has(row.revoke_reason)) blocked.add(row.bundle_key);
  }
  return blocked;
}

interface RevokedGraduationRow {
  bundle_key: string;
  graduated_at: string;
}

function canonicalTime(value: string): string {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error("correction graduation time must be valid");
  return new Date(parsed).toISOString();
}

function validateSourceHead(value: string): void {
  if (!/^[0-9a-f]{7,64}$/iu.test(value)) throw new Error("correction graduation source head must be a git hash");
}

function compareText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort(compareText);
}

function isSafeProposalText(value: string): boolean {
  const normalized = value.normalize("NFKC").trim();
  if (normalized.length === 0 || PATH_VALUE.test(normalized) || SECRET_VALUE.test(normalized)) return false;
  return !UNSAFE_PROPOSAL_TEXT.test(normalized);
}

function extractRuleTextTriggers(ruleTexts: readonly string[]): string[] {
  const triggers: string[] = [];
  for (const ruleText of ruleTexts) {
    const searchableText = ruleText.normalize("NFKC").replace(RULE_TEXT_GENERIC_WORD_PATTERN, " ");
    const words = searchableText.match(RULE_TEXT_WORD_PATTERN) ?? [];
    for (const word of words) {
      const wordLength = Array.from(word).length;
      const isAsciiWord = /^[A-Za-z0-9]+$/u.test(word) && /[A-Za-z]/u.test(word);
      const isKatakanaWord = /^[\p{Script=Katakana}ー]+$/u.test(word) && /\p{Script=Katakana}/u.test(word);
      const isKanjiWord = /^[\p{Script=Han}々〆ヶ]+$/u.test(word) && /\p{Script=Han}/u.test(word);
      const minimumLength = isKanjiWord ? 2 : 3;
      if ((!isAsciiWord && !isKatakanaWord && !isKanjiWord) || wordLength < minimumLength) continue;
      if (!isSafeProposalText(word) || triggers.includes(word)) continue;
      triggers.push(word);
    }
  }
  return triggers;
}

function assertGraduationTables(db: Pick<Database.Database, "prepare">): void {
  const requiredTables = [
    "owner_correction_graduations",
    "owner_correction_strength_events",
    "owner_correction_principle_members",
  ];
  const placeholders = requiredTables.map(() => "?").join(", ");
  const result = db.prepare(`
    SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders})
  `).get(...requiredTables) as { count: number };
  if (result.count !== requiredTables.length) throw new Error("schema version 13 is missing owner correction graduation tables");
}

function principleMemberEligibilitySql(): string {
  return `
    AND (
      bundle.bundle_key NOT LIKE 'pr:v1:%'
      OR EXISTS (
        SELECT 1 FROM owner_correction_principle_members AS attached
        WHERE attached.principle_key = bundle.bundle_key
      )
    )
    AND NOT EXISTS (
      SELECT 1
      FROM owner_correction_principle_members AS member
      JOIN owner_correction_bundles AS memberBundle ON memberBundle.bundle_key = member.member_key
      JOIN owner_correction_versions AS memberVersion
        ON memberVersion.bundle_key = memberBundle.bundle_key AND memberVersion.version = memberBundle.version
        WHERE member.principle_key = bundle.bundle_key
        AND (
          memberBundle.status NOT IN ('candidate','confirmed')
          OR memberVersion.status NOT IN ('candidate','confirmed')
          OR memberBundle.visibility <> 'owner' OR memberVersion.visibility <> 'owner'
          OR memberBundle.lifetime_kind NOT IN ('explicit_continuing','inferred')
          OR memberVersion.lifetime_kind NOT IN ('explicit_continuing','inferred')
          OR memberBundle.topic_key = 'model_routing'
        )
    )
  `;
}

export function resolveGraduationMode(raw: string | undefined): GraduationMode {
  return readEnvironmentMode({
    name: "WASURENAGUSA_GRADUATION",
    value: raw,
    acceptedValues: ["off", "shadow", "on"],
    defaultValue: "off",
    invalidValue: "off",
    lowercase: true,
  });
}

export function isCorrectionGraduationEnabled(mode = resolveGraduationMode(process.env.WASURENAGUSA_GRADUATION)): boolean {
  return mode !== "off";
}

function hasGraduationTable(db: Pick<Database.Database, "prepare">): boolean {
  return tableExists(db as Database.Database, "owner_correction_graduations");
}

export function correctionGraduationExclusionSql(
  db: Pick<Database.Database, "prepare">,
  mode?: GraduationMode,
): string {
  if ((mode ?? resolveGraduationMode(process.env.WASURENAGUSA_GRADUATION)) !== "on" || !hasGraduationTable(db)) return "";
  return `
    AND NOT EXISTS (
      SELECT 1 FROM owner_correction_graduations AS graduation
      WHERE graduation.bundle_key = b.bundle_key AND graduation.revoked_at IS NULL
    )
  `;
}

function readEvidenceBundleKeys(db: Pick<Database.Database, "prepare">, bundleKey: string): string[] {
  const sourceKeys = bundleKey.startsWith(PRINCIPLE_PREFIX)
    ? (db.prepare(`
        SELECT member_key FROM owner_correction_principle_members
        WHERE principle_key = ? ORDER BY member_key
      `).all(bundleKey) as Array<{ member_key: string }>).map((row) => row.member_key)
    : [bundleKey];
  return uniqueSorted([...sourceKeys, bundleKey]);
}

function readEvidenceSources(db: Pick<Database.Database, "prepare">, bundleKey: string): GraduationSourceRow[] {
  const keys = readEvidenceBundleKeys(db, bundleKey);
  if (keys.length === 0) throw new Error("correction graduation source bundles are missing");
  const placeholders = keys.map(() => "?").join(", ");
  return db.prepare(`
    SELECT bundle.bundle_key, version.rule_text, bundle.topic_key, version.conditions, version.polarity
    FROM owner_correction_bundles AS bundle
    JOIN owner_correction_versions AS version
      ON version.bundle_key = bundle.bundle_key AND version.version = bundle.version
    WHERE bundle.bundle_key IN (${placeholders})
    ORDER BY bundle.bundle_key
  `).all(...keys) as GraduationSourceRow[];
}

function readBundleEvidenceMetrics(
  db: Pick<Database.Database, "prepare">,
  bundleKey: string,
  at: string,
): BundleEvidenceMetrics {
  const keys = readEvidenceBundleKeys(db, bundleKey);
  const placeholders = keys.map(() => "?").join(", ");
  const metrics = db.prepare(`
    SELECT COUNT(DISTINCT event.session_id_hash) AS sessions,
      COUNT(DISTINCT date(event.observed_at)) AS days
    FROM owner_correction_evidence AS evidence
    JOIN owner_correction_events AS event ON event.event_id = evidence.event_id
    WHERE evidence.bundle_key IN (${placeholders})
      AND julianday(event.observed_at) <= julianday(?)
  `).get(...keys, at) as BundleEvidenceMetrics;
  if (metrics.sessions < 1) throw new Error("correction graduation evidence requires at least one source session");
  return metrics;
}

function readGraduationBundles(
  db: Pick<Database.Database, "prepare">,
  at: string,
): GraduationBundleRow[] {
  return db.prepare(`
    SELECT bundle.bundle_key, bundle.memory_id, currentVersion.rule_text, bundle.topic_key, bundle.visibility,
      bundle.status, bundle.intensity, bundle.lifetime_kind, bundle.confirmed_at, bundle.expires_at
    FROM owner_correction_bundles AS bundle
    JOIN owner_correction_versions AS currentVersion
      ON currentVersion.bundle_key = bundle.bundle_key AND currentVersion.version = bundle.version
    JOIN memories AS memory ON memory.id = bundle.memory_id
    WHERE bundle.status = 'confirmed' AND memory.state = 'active' AND memory.category = 'dont'
      AND bundle.visibility = 'owner'
      AND bundle.lifetime_kind IN ('explicit_continuing','inferred')
      AND bundle.topic_key <> 'model_routing'
      AND currentVersion.status = 'confirmed' AND currentVersion.visibility = 'owner'
      AND currentVersion.lifetime_kind IN ('explicit_continuing','inferred')
      AND bundle.confirmed_at IS NOT NULL
      AND julianday(bundle.confirmed_at) <= julianday(?)
      AND (bundle.expires_at IS NULL OR julianday(bundle.expires_at) > julianday(?))
      ${principleMemberEligibilitySql()}
    ORDER BY bundle.bundle_key
  `).all(at, at) as GraduationBundleRow[];
}

function isSpecificTrigger(trigger: string): boolean {
  const normalized = trigger.trim();
  return Array.from(normalized).length >= 2 && !GENERIC_TRIGGERS.has(normalized.toLowerCase());
}

function readTopicTriggers(topicKey: string): readonly string[] {
  if (topicKey === EXPLICIT_TOPIC_KEY) return [];
  if (!Object.hasOwn(TOPIC_TRIGGERS, topicKey)) throw new GraduationEntryError("unsupported_topic");
  return TOPIC_TRIGGERS[topicKey];
}

function readConditionValues(source: GraduationSourceRow): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source.conditions);
  } catch {
    throw new GraduationEntryError("invalid_conditions");
  }
  if (source.topic_key === EXPLICIT_TOPIC_KEY) {
    if (
      parsed !== null && typeof parsed === "object" && "kind" in parsed && parsed.kind === EXPLICIT_TOPIC_KEY &&
      "scene" in parsed && typeof parsed.scene === "string"
    ) return [];
    throw new GraduationEntryError("invalid_conditions");
  }
  if (Array.isArray(parsed) && parsed.length === 0) return [];
  const input = parseCorrectionRuleInput(source.conditions);
  if (!input) throw new GraduationEntryError("invalid_conditions");
  return Object.values(input.requiredValues);
}

function deriveEntry(
  db: Pick<Database.Database, "prepare">,
  bundle: GraduationBundleRow,
  at: string,
): CorrectionGraduationEntry {
  if (!/^(?:pr:v1|oc:v1|oc:v2):[0-9a-f]{64}$/iu.test(bundle.bundle_key)) throw new GraduationEntryError("other");
  const topicTriggers = readTopicTriggers(bundle.topic_key);
  if (!isSafeProposalText(bundle.rule_text)) throw new GraduationEntryError("unsafe_text");
  const sources = readEvidenceSources(db, bundle.bundle_key);
  const orderedSources = [
    ...sources.filter((source) => source.bundle_key === bundle.bundle_key),
    ...sources.filter((source) => source.bundle_key !== bundle.bundle_key),
  ];
  const ruleTextTriggers = extractRuleTextTriggers(orderedSources.map((source) => source.rule_text));
  const fallbackTriggers: string[] = [];
  const conditionTriggers: string[] = [];
  if (ruleTextTriggers.length === 0) fallbackTriggers.push(...topicTriggers);
  const excludePatterns: string[] = [];
  for (const source of orderedSources) {
    if (bundle.topic_key === "principle" && source.bundle_key !== bundle.bundle_key) {
      const sourceTopicTriggers = readTopicTriggers(source.topic_key);
      if (ruleTextTriggers.length === 0) fallbackTriggers.push(...sourceTopicTriggers);
    }
    if (source.polarity === "negative") {
      for (const marker of NEGATIVE_EXCLUSION_MARKERS) {
        if (source.rule_text.includes(marker)) excludePatterns.push(marker);
      }
    }
    for (const value of readConditionValues(source)) {
      const normalized = value.normalize("NFKC").replace(/\s+/gu, " ").trim();
      if (isSafeProposalText(normalized) && Array.from(normalized).length <= 40) conditionTriggers.push(normalized);
    }
  }
  const proposalTriggers = (ruleTextTriggers.length > 0
    ? ruleTextTriggers.filter(isSafeProposalText)
    : uniqueSorted([...fallbackTriggers, ...conditionTriggers].filter(isSafeProposalText))
  ).filter(isSpecificTrigger).slice(0, 8);
  const sortedExclusions = uniqueSorted(excludePatterns.filter(isSafeProposalText));
  const evidenceMetrics = readBundleEvidenceMetrics(db, bundle.bundle_key, at);
  return {
    principle_key: bundle.bundle_key,
    rule_text: bundle.rule_text,
    topic_key: bundle.topic_key,
    delivery: proposalTriggers.length > 0 ? "scene" : "always",
    triggers: proposalTriggers,
    exclude_patterns: sortedExclusions,
    types: [],
    evidence: {
      sessions: evidenceMetrics.sessions,
      days: evidenceMetrics.days,
      injected_sessions: evidenceMetrics.sessions,
      failures_after_injection: 0,
      violations: 0,
    },
  };
}

function revokeGraduationsWithNewEvidence(
  db: Pick<Database.Database, "prepare">,
  at: string,
): number {
  const rows = db.prepare(`
    SELECT graduation.bundle_key, graduation.graduated_at
    FROM owner_correction_graduations AS graduation
    WHERE graduation.revoked_at IS NULL AND julianday(graduation.graduated_at) < julianday(?)
      AND EXISTS (
        SELECT 1
        FROM owner_correction_evidence AS evidence
        JOIN owner_correction_events AS event ON event.event_id = evidence.event_id
        WHERE julianday(event.observed_at) > julianday(graduation.graduated_at)
          AND julianday(event.observed_at) <= julianday(?)
          AND event.source_kind <> 'legacy_import'
          AND (
            evidence.bundle_key = graduation.bundle_key
            OR EXISTS (
              SELECT 1 FROM owner_correction_principle_members AS member
              WHERE member.principle_key = graduation.bundle_key AND member.member_key = evidence.bundle_key
            )
          )
      )
    ORDER BY graduation.bundle_key, graduation.graduated_at
  `).all(at, at) as RevokedGraduationRow[];
  return recordEvidenceRevocations(db, rows, at);
}

export function revokeCorrectionGraduationForEvidence(
  db: Pick<Database.Database, "prepare">,
  bundleKey: string,
  at: string,
): void {
  if (!hasGraduationTable(db)) return;
  const rows = db.prepare(`
    SELECT bundle_key, graduated_at FROM owner_correction_graduations
    WHERE bundle_key = ? AND revoked_at IS NULL
  `).all(bundleKey) as RevokedGraduationRow[];
  if (rows.length > 0) recordEvidenceRevocations(db, rows, canonicalTime(at));
}

function recordEvidenceRevocations(
  db: Pick<Database.Database, "prepare">,
  rows: readonly RevokedGraduationRow[],
  at: string,
): number {
  if (rows.length === 0) return 0;
  const update = db.prepare(`
    UPDATE owner_correction_graduations
    SET revoked_at = ?, revoke_reason = 'new_evidence'
    WHERE bundle_key = ? AND graduated_at = ? AND revoked_at IS NULL
  `);
  let revoked = 0;
  const changedBundles = new Map<string, number>();
  for (const row of rows) {
    const changed = update.run(at, row.bundle_key, row.graduated_at).changes;
    if (changed === 1) {
      revoked += changed;
      const previousCount = changedBundles.get(row.bundle_key);
      if (previousCount === undefined) changedBundles.set(row.bundle_key, 1);
      else changedBundles.set(row.bundle_key, previousCount + 1);
    }
  }
  for (const [bundleKey, graduationCount] of changedBundles) {
    increaseStrengthAfterRevocation(db, bundleKey, at, graduationCount);
  }
  return revoked;
}

function increaseStrengthAfterRevocation(
  db: Pick<Database.Database, "prepare">,
  bundleKey: string,
  at: string,
  graduationCount: number,
): void {
  const bundle = db.prepare(`
    SELECT intensity, memory_id, first_seen_at FROM owner_correction_bundles WHERE bundle_key = ?
  `).get(bundleKey) as { intensity: number; memory_id: string | null; first_seen_at: string } | undefined;
  if (!bundle) throw new Error("graduated correction bundle was not found during revocation");
  const existingEvent = db.prepare(`
    SELECT 1 AS present FROM owner_correction_strength_events
    WHERE bundle_key = ? AND at = ? AND reason = 'graduation_revoke'
  `).get(bundleKey, at);
  if (existingEvent) return;

  const baseIntensity = getStrengthBaseIntensity(db, {
    bundleKey,
    firstSeenAt: bundle.first_seen_at,
    intensity: bundle.intensity,
  });
  const priorCorrections = db.prepare(`
    SELECT COALESCE(SUM(delta), 0) AS delta FROM owner_correction_strength_events
    WHERE bundle_key = ? AND at >= ?
  `).get(bundleKey, bundle.first_seen_at) as { delta: number };
  const nextIntensity = Math.max(bundle.intensity, Math.min(5, baseIntensity + priorCorrections.delta + 1));
  db.prepare(`
    INSERT INTO owner_correction_strength_events (
      bundle_key, at, from_intensity, to_intensity, delta, reason, basis
    ) VALUES (?, ?, ?, ?, ?, 'graduation_revoke', ?)
  `).run(bundleKey, at, bundle.intensity, nextIntensity, 1, JSON.stringify({
    signal: "graduation_revoke",
    graduationCount,
    baseIntensity,
  }));
  db.prepare("UPDATE owner_correction_bundles SET intensity = ? WHERE bundle_key = ?")
    .run(nextIntensity, bundleKey);
  if (bundle.memory_id !== null) {
    db.prepare("UPDATE memories SET intensity = ? WHERE id = ? AND (intensity IS NULL OR intensity < ?)")
      .run(nextIntensity, bundle.memory_id, nextIntensity);
  }
}

function readGraduationHistory(
  db: Pick<Database.Database, "prepare">,
): GraduationHistoryRow[] {
  return db.prepare(`
    SELECT bundle_key, graduated_at, revoked_at, revoke_reason FROM owner_correction_graduations
    ORDER BY bundle_key, graduated_at
  `).all() as GraduationHistoryRow[];
}

function buildProposal(
  db: Pick<Database.Database, "prepare">,
  input: CorrectionGraduationProposalOptions,
  history: readonly GraduationHistoryRow[],
  skipped: GraduationSkipCounts,
): CorrectionGraduationProposal {
  const activeKeys = new Set(history.filter((row) => row.revoked_at === null).map((row) => row.bundle_key));
  const blockedKeys = readRegraduationBlockedKeys(history);
  const entries: CorrectionGraduationEntry[] = [];
  const unexpectedFailures = new Map<string, number>();
  for (const bundle of readGraduationBundles(db, input.at)) {
    if (bundle.confirmed_at === null) continue;
    if (!activeKeys.has(bundle.bundle_key) && blockedKeys.has(bundle.bundle_key)) continue;
    try {
      if (bundle.bundle_key.startsWith(PRINCIPLE_PREFIX)
        && !hasCorrectionComplianceCheckerForPrinciple(db as Database.Database, bundle.bundle_key)) continue;
      entries.push(deriveEntry(db, bundle, input.at));
    } catch (error) {
      if (error instanceof GraduationEntryError) {
        skipped[error.reason] += 1;
      } else {
        // 想定していない失敗も1件で全体を止めないが、黙って捨てない。理由と件数を stderr に残す
        // （束のキーと規則文は出さない）。
        skipped.other += 1;
        let message = String(error);
        if (error instanceof Error) message = error.message;
        unexpectedFailures.set(message, (unexpectedFailures.get(message) ?? 0) + 1);
      }
    }
  }
  for (const [message, count] of unexpectedFailures) {
    process.stderr.write(`correction graduation skipped ${count} bundle(s): ${message}\n`);
  }
  entries.sort((left, right) => compareText(left.principle_key, right.principle_key));
  return {
    schema: 1,
    generated_at: input.at,
    source_head: input.sourceHead.toLowerCase(),
    principles: entries,
  };
}

function reconcileSceneGraduations(
  db: Pick<Database.Database, "prepare">,
  proposal: CorrectionGraduationProposal,
  history: readonly GraduationHistoryRow[],
  scenes: readonly Scene[],
): { newlyGraduated: number; revoked: number } {
  const coveredKeys = new Set<string>();
  for (const scene of scenes) {
    if (!scene.enabled || scene.covers === undefined) continue;
    for (const bundleKey of scene.covers) coveredKeys.add(bundleKey);
  }
  const linkedKeys = new Set(proposal.principles
    .filter((entry) => coveredKeys.has(entry.principle_key))
    .map((entry) => entry.principle_key));
  const activeKeys = new Set(history.filter((row) => row.revoked_at === null).map((row) => row.bundle_key));
  const blockedKeys = readRegraduationBlockedKeys(history);
  const at = proposal.generated_at;
  const unlink = db.prepare(`
    UPDATE owner_correction_graduations
    SET revoked_at = ?, revoke_reason = 'scene_unlinked'
    WHERE bundle_key = ? AND graduated_at = ? AND revoked_at IS NULL
  `);
  let revoked = 0;
  for (const row of history) {
    if (row.revoked_at !== null || linkedKeys.has(row.bundle_key)) continue;
    revoked += unlink.run(at, row.bundle_key, row.graduated_at).changes;
  }

  const newKeys = [...linkedKeys].filter((bundleKey) => !activeKeys.has(bundleKey) && !blockedKeys.has(bundleKey));
  if (newKeys.length === 0) return { newlyGraduated: 0, revoked };
  const proposalHash = createHash("sha256").update(JSON.stringify(proposal), "utf8").digest("hex");
  const insert = db.prepare(`
    INSERT INTO owner_correction_graduations (bundle_key, graduated_at, proposal_hash)
    VALUES (?, ?, ?)
  `);
  for (const bundleKey of newKeys) insert.run(bundleKey, at, proposalHash);
  return { newlyGraduated: newKeys.length, revoked };
}

export function createCorrectionGraduationProposal(
  storage: Pick<SQLiteStorage, "runCorrectionTransaction">,
  input: CorrectionGraduationProposalOptions,
  writeProposal?: CorrectionGraduationProposalWriter,
): CorrectionGraduationResult | null {
  const mode = resolveGraduationMode(process.env.WASURENAGUSA_GRADUATION);
  if (mode === "off") return null;
  const at = canonicalTime(input.at);
  validateSourceHead(input.sourceHead);
  return storage.runCorrectionTransaction(({ db }) => {
    if (getSchemaVersion(db as Database.Database) < CORRECTION_PRINCIPLES_SCHEMA_VERSION) return null;
    assertGraduationTables(db);
    const counts = emptyCorrectionGraduationCounts();
    if (mode === "on") counts.revoked = revokeGraduationsWithNewEvidence(db, at);
    const history = readGraduationHistory(db);
    const proposal = buildProposal(db, { ...input, at }, history, counts.skipped);
    if (writeProposal !== undefined) writeProposal(proposal);
    // scenes が undefined ＝ 場面のファイルが読めなかった夜。卒業の記録を変えない。
    if (mode === "on" && input.scenes !== undefined) {
      const linked = reconcileSceneGraduations(db, proposal, history, input.scenes);
      counts.newlyGraduated = linked.newlyGraduated;
      counts.revoked += linked.revoked;
    }
    const active = db.prepare("SELECT COUNT(*) AS count FROM owner_correction_graduations WHERE revoked_at IS NULL")
      .get() as { count: number };
    counts.graduatedCount = active.count;
    counts.candidateCount = proposal.principles.length;
    return { proposal, ...counts };
  });
}
