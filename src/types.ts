// SPDX-License-Identifier: AGPL-3.0-only
/** "in-place": a stand-in put only where its own detector finds the value, never wherever the word appears */
export type HandlingMode = "replace" | "generalise" | "suppress" | "passthrough" | "in-place";
export type SensitivityTier = 1 | 2 | 3 | 4;
export type CoherenceGroup = "identity" | "address" | "financial" | "none";
export type ReviewAction = "auto" | "review" | "ignore";
export type VariantId = "v1" | "v2" | "v3";
export type ProviderKind = "mock" | "openai" | "anthropic" | "lmstudio";

export interface OntologyConcept {
  tier: SensitivityTier;
  handling: HandlingMode;
  coherenceGroup: CoherenceGroup;
  description: string;
  aliases: string[];
}

export interface OntologyRelationship {
  from: string;
  relation: string;
  to: string;
}

export interface OntologySchema {
  version: string;
  concepts: Record<string, OntologyConcept>;
  relationships: OntologyRelationship[];
}

export type CellValue = string | number | boolean | null | undefined;
export type Row = Record<string, CellValue>;

export interface SheetTable {
  sheetName: string;
  headers: string[];
  rows: Row[];
}

export interface RegexHit {
  concept: string;
  match: string;
  start: number;
  end: number;
  confidence: number;
  validated: boolean;
  /** found only because of a keyword before it ("DOB: ..."), so the value sits inside free text */
  contextual?: boolean;
}

export interface ColumnProfile {
  name: string;
  concept: string;
  tier: SensitivityTier;
  handling: HandlingMode;
  confidence: number;
  action: ReviewAction;
  method: "header+regex" | "regex" | "header-only" | "semantic-hybrid" | "neighbour-boost" | "unique-id" | "high-cardinality" | "user-rule" | "local-model" | "none";
  regexHitRate: number;
  shapeConsistency: number;
  sampleValues: string[];
}

/**
 * A per-column decision that overrides the classifier: from the user (asked through MCP), an
 * administrator policy, or a local model. "cloak" swaps values for fakes (as `concept` when given),
 * "keep" sends them as they are, "generalise" turns numbers into bands and dates into years,
 * "remove" suppresses the column.
 */
export interface ColumnRule {
  action: "cloak" | "keep" | "generalise" | "remove";
  concept?: string;
  source?: "user" | "policy" | "model";
}

export interface ReviewItem {
  rowIndex: number;
  column: string;
  concept: string;
  reason: string;
  confidence: number;
}

export interface AuditEntry {
  timestamp: string;
  concept: string;
  tier: SensitivityTier;
  handling: HandlingMode;
  method: string;
  confidence: number;
  chunk: number;
  rowsAffected: number;
  column?: string;
}

export interface EncodedPayload {
  version: number;
  createdAt: string;
  vaultEpoch: string;
  columns: Array<{
    name: string;
    concept: string;
    handling: HandlingMode;
    tier: SensitivityTier;
    /** Low-confidence column scanned cell-by-cell as free text (fail-closed); decode as text */
    textScan?: boolean;
  }>;
  rows: Row[];
  rowCount: number;
  integrity: string;
  sourceDigest?: string;
}

export interface DecodeValueResult {
  ok: boolean;
  value?: string;
  handling?: HandlingMode;
  error?: string;
  matchType?: "exact" | "normalized" | "fuzzy";
}

export interface DecodePayloadResult {
  ok: boolean;
  rows: Row[];
  restoredCount: number;
  unknownTokens: Array<{ rowIndex: number; column: string; token: string }>;
  residualWarnings: string[];
  sourceDigestExpected?: string;
  sourceDigestActual?: string;
  sourceIntegrityMatch?: boolean;
  error?: string;
}

export interface ProviderConfig {
  provider: ProviderKind;
  model: string;
  baseUrl?: string;
  apiKey?: string;
  embeddingModel?: string;
  embeddingBaseUrl?: string;
  temperature?: number;
  maxTokens?: number;
}

export interface LangSmithConfig {
  enabled?: boolean;
  apiKey?: string;
  project?: string;
  endpoint?: string;
}

export interface LangSmithSpanSummary {
  name: string;
  runType: "chain" | "tool" | "retriever" | "llm" | "parser";
  durationMs: number;
  inputs: Record<string, unknown>;
  outputs: Record<string, unknown>;
}

export interface LangSmithTraceReport {
  enabled: boolean;
  traced: boolean;
  traceId: string;
  project: string;
  endpoint: string;
  error?: string;
  spans: LangSmithSpanSummary[];
}

export interface LangfuseConfig {
  enabled?: boolean;
  publicKey?: string;
  secretKey?: string;
  baseUrl?: string;
}

export interface LangfuseTraceReport {
  enabled: boolean;
  traced: boolean;
  traceId: string;
  baseUrl: string;
  traceUrl?: string;
  mode?: "otlp" | "legacy-ingestion" | "local-preview";
  error?: string;
  observations: Array<{
    name: string;
    type: "agent" | "chain" | "tool" | "retriever" | "generation" | "guardrail";
    durationMs: number;
    input: Record<string, unknown>;
    output: Record<string, unknown>;
  }>;
}

export interface WireTrace {
  variant: VariantId;
  provider: ProviderKind;
  model: string;
  cloakedQuery: string;
  retrievedRowIndices: number[];
  prunedColumns: string[];
  outboundPayload: unknown;
  rawModelResponse: string;
  restoredResponse: string;
  cacheStatus: {
    promptCacheHit: boolean;
    answerCacheHit: boolean;
    cacheReason: string;
  };
  citations: Array<{ tag: string; rowIndex: number; sheet: string }>;
  residualFakeWarnings: string[];
  timingsMs: {
    profileAndCloak: number;
    retrieve: number;
    llmCall: number;
    decode: number;
    total: number;
  };
  auditSummary: AuditEntry[];
  reviewItems: ReviewItem[];
  columns: ColumnProfile[];
  entityGraphSummary?: {
    nodeCount: number;
    edgeCount: number;
    matchedNodes: string[];
    localAggregations?: Record<string, unknown>;
  };
  tokenUsage?: Record<string, unknown>;
  langsmith?: LangSmithTraceReport;
  langfuse?: LangfuseTraceReport;
  metrics?: import("./metrics.js").RunMetrics;
  guardrails?: import("./guardrails.js").GuardReport;
}
