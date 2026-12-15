// SPDX-License-Identifier: AGPL-3.0-only
import { escapeRegExp } from "@openmasq/redact";
import { SwaparangState } from "./cache.js";
import { detectRegexHits } from "./regex.js";
import { GUARD_MARKER_RX, type GuardReport } from "./guardrails.js";
import { SheetTable, WireTrace } from "./types.js";

/**
 * Per-run evaluation metrics. VALUE-FREE by construction: only counts, rates, timings, concept
 * names and column headers — never a real or fake value — so they can be kept, charted and shared.
 */
export interface RunMetrics {
  id: number;
  ts: string;
  variant: WireTrace["variant"];
  provider: WireTrace["provider"];
  model: string;
  latencyMs: { cloak: number; retrieve: number; llm: number; decode: number; total: number };
  cache: { promptHit: boolean; answerHit: boolean };
  privacy: {
    /** Real vault values found in the outbound payload. Anything above 0 is a leak. */
    realValuesOnWire: number;
    /** Ontology concepts of those leaked values (never the values) */
    leakConcepts: string[];
    /** PII-shaped spans on the wire that the vault doesn't know (review signal, not a proven leak) */
    unvaultedPiiShapes: number;
    unvaultedConcepts: string[];
    /** Distinct synthetic tokens sent (how much was cloaked) */
    fakesOnWire: number;
  };
  restore: { fakesInReply: number; residualWarnings: number; restoreRate: number | null };
  citations: { total: number; valid: number; validity: number | null };
  retrieval: { rowsRetrieved: number; rowsTotal: number; colsSent: number; colsTotal: number; contextReduction: number | null };
  tokens: { promptEst: number };
  guardrails: { findings: number; redactions: number; warnings: number; blocked: boolean; byCategory: Record<string, number> };
  classification: {
    columns: number;
    auto: number;
    review: number;
    ignore: number;
    meanConfidence: number | null;
    byConcept: Record<string, number>;
    reviewItems: number;
  };
}

const round = (n: number, d = 3) => Number(n.toFixed(d));

function wordHit(text: string, value: string): boolean {
  return new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(value)}(?![A-Za-z0-9])`).test(text);
}

export function computeRunMetrics(id: number, trace: WireTrace, tables: SheetTable[], state: SwaparangState): RunMetrics {
  const vault = state.vault;
  const outbound = trace.outboundPayload as { body?: unknown } | undefined;
  // Model-visible content only (endpoint/headers are not data and the key is already redacted)
  const wire = JSON.stringify(outbound?.body ?? outbound ?? "");

  // --- Privacy egress check -------------------------------------------------------------
  // 1. Find the synthetic tokens on the wire, then mask them out. Otherwise a single-word real
  //    ("Patel") would be "found" inside another person's multi-word fake ("Krishna Patel").
  const fakesOnWire = new Set<string>();
  for (const rec of vault.findCandidateFakesForText(wire)) {
    if (rec.fake.length >= 3 && !rec.fake.startsWith("[") && wire.includes(rec.fake) && wordHit(wire, rec.fake)) {
      fakesOnWire.add(rec.fake);
    }
  }
  let masked = wire;
  for (const fake of [...fakesOnWire].sort((a, b) => b.length - a.length)) {
    masked = masked.replace(new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(fake)}(?![A-Za-z0-9])`, "g"), " ⁣ ");
  }
  // Guardrail markers ([REDACTED:rule-name]) hold an admin-written rule name, never user data. A vault
  // entry made from one (before markers were shielded) must not count as a leak
  masked = masked.replace(GUARD_MARKER_RX, " ⁣ ");
  // 2. Any real vault value still present in what's left is a leak
  const leakedReals = new Set<string>();
  const leakConcepts = new Set<string>();
  const maskedLower = masked.toLowerCase();
  for (const rec of vault.findCandidateRealsForText(masked)) {
    if (rec.real.length < 4 || rec.handling === "passthrough") continue;
    // A real that is also some record's fake is ambiguous on the wire; the fake reading wins
    if (vault.hasFake(rec.real) || leakedReals.has(rec.real)) continue;
    if (!maskedLower.includes(rec.real.toLowerCase())) continue;
    if (wordHit(masked, rec.real)) {
      leakedReals.add(rec.real);
      leakConcepts.add(rec.concept);
    }
  }
  const unvaulted = detectRegexHits(masked).filter((h) => !vault.hasFake(h.match) && !vault.getByFake(h.match));

  // --- Restore fidelity -----------------------------------------------------------------
  const reply = trace.rawModelResponse || "";
  const fakesInReply = new Set<string>();
  if (!trace.cacheStatus.answerCacheHit) {
    for (const rec of vault.findCandidateFakesForText(reply)) {
      if (rec.fake.length >= 3 && !rec.fake.startsWith("[") && reply.includes(rec.fake) && wordHit(reply, rec.fake)) {
        fakesInReply.add(rec.fake);
      }
    }
  }
  const residual = trace.residualFakeWarnings.length;
  const restoreDen = fakesInReply.size + residual;

  // --- Citations: a cited row must be one that was actually retrieved -------------------
  const retrieved = new Set(trace.retrievedRowIndices);
  const validCitations = trace.citations.filter((c) => retrieved.has(c.rowIndex)).length;

  // --- Retrieval / context reduction ----------------------------------------------------
  const rowsTotal = trace.variant === "v3" ? tables.reduce((s, t) => s + t.rows.length, 0) : tables[0]?.rows.length ?? 0;
  const colsTotal = trace.columns.length;
  const colsSent = trace.prunedColumns.length || colsTotal;
  const rowsRetrieved = trace.retrievedRowIndices.length;
  const fullCells = rowsTotal * colsTotal;

  // --- Classification -------------------------------------------------------------------
  const byConcept: Record<string, number> = {};
  let auto = 0;
  let review = 0;
  let ignore = 0;
  let confSum = 0;
  for (const c of trace.columns) {
    byConcept[c.concept] = (byConcept[c.concept] ?? 0) + 1;
    if (c.action === "auto") auto++;
    else if (c.action === "review") review++;
    else ignore++;
    confSum += c.confidence;
  }

  const usage = (trace.tokenUsage ?? {}) as Record<string, unknown>;
  const promptEst = Number(usage.prompt_tokens ?? usage.input_tokens ?? usage.prompt_tokens_est ?? Math.ceil(wire.length / 4)) || 0;

  return {
    id,
    ts: new Date().toISOString(),
    variant: trace.variant,
    provider: trace.provider,
    model: trace.model,
    latencyMs: {
      cloak: trace.timingsMs.profileAndCloak,
      retrieve: trace.timingsMs.retrieve,
      llm: trace.timingsMs.llmCall,
      decode: trace.timingsMs.decode,
      total: trace.timingsMs.total
    },
    cache: { promptHit: trace.cacheStatus.promptCacheHit, answerHit: trace.cacheStatus.answerCacheHit },
    privacy: {
      realValuesOnWire: leakedReals.size,
      leakConcepts: [...leakConcepts].sort(),
      unvaultedPiiShapes: unvaulted.length,
      unvaultedConcepts: [...new Set(unvaulted.map((h) => h.concept))].sort(),
      fakesOnWire: fakesOnWire.size
    },
    restore: {
      fakesInReply: fakesInReply.size,
      residualWarnings: residual,
      restoreRate: restoreDen > 0 ? round(fakesInReply.size / restoreDen) : null
    },
    citations: {
      total: trace.citations.length,
      valid: validCitations,
      validity: trace.citations.length > 0 ? round(validCitations / trace.citations.length) : null
    },
    retrieval: {
      rowsRetrieved,
      rowsTotal,
      colsSent,
      colsTotal,
      contextReduction: fullCells > 0 ? round(Math.max(0, 1 - (rowsRetrieved * colsSent) / fullCells)) : null
    },
    tokens: { promptEst },
    guardrails: {
      findings: trace.guardrails?.totalFindings ?? 0,
      redactions: trace.guardrails?.redactions ?? 0,
      warnings: trace.guardrails?.warnings ?? 0,
      blocked: trace.guardrails?.blocked ?? false,
      byCategory: { ...(trace.guardrails?.byCategory ?? {}) }
    },
    classification: {
      columns: trace.columns.length,
      auto,
      review,
      ignore,
      meanConfidence: trace.columns.length > 0 ? round(confSum / trace.columns.length) : null,
      byConcept,
      reviewItems: trace.reviewItems.length
    }
  };
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

const mean = (xs: Array<number | null>) => {
  const v = xs.filter((x): x is number => typeof x === "number");
  return v.length ? round(v.reduce((a, b) => a + b, 0) / v.length) : null;
};

export interface VariantSummary {
  runs: number;
  latencyP50: number | null;
  latencyP95: number | null;
  cacheHitRate: number | null;
  leakRuns: number;
  realValuesOnWire: number;
  restoreRate: number | null;
  citationValidity: number | null;
  contextReduction: number | null;
  autoClassifiedRate: number | null;
}

function summarize(runs: RunMetrics[]): VariantSummary {
  const totals = runs.map((r) => r.latencyMs.total).sort((a, b) => a - b);
  return {
    runs: runs.length,
    latencyP50: percentile(totals, 50),
    latencyP95: percentile(totals, 95),
    cacheHitRate: runs.length ? round(runs.filter((r) => r.cache.answerHit || r.cache.promptHit).length / runs.length) : null,
    leakRuns: runs.filter((r) => r.privacy.realValuesOnWire > 0).length,
    realValuesOnWire: runs.reduce((s, r) => s + r.privacy.realValuesOnWire, 0),
    restoreRate: mean(runs.map((r) => r.restore.restoreRate)),
    citationValidity: mean(runs.map((r) => r.citations.validity)),
    contextReduction: mean(runs.map((r) => r.retrieval.contextReduction)),
    autoClassifiedRate: mean(runs.map((r) => (r.classification.columns ? r.classification.auto / r.classification.columns : null)))
  };
}

/** In-memory ring buffer of value-free run metrics (resets on restart). */
export interface BlockedRequest {
  id: number;
  ts: string;
  variant: string;
  blockedBy?: string;
  findings: number;
  byCategory: Record<string, number>;
}

export class MetricsStore {
  private runs: RunMetrics[] = [];
  private blocked: BlockedRequest[] = [];
  private nextId = 1;
  /** who made each run (kept out of the records themselves) */
  private by = new WeakMap<RunMetrics | BlockedRequest, string>();
  constructor(private capacity = 200) {}

  record(trace: WireTrace, tables: SheetTable[], state: SwaparangState, owner = ""): RunMetrics {
    const m = computeRunMetrics(this.nextId++, trace, tables, state);
    this.by.set(m, owner);
    this.runs.push(m);
    if (this.runs.length > this.capacity) this.runs.splice(0, this.runs.length - this.capacity);
    return m;
  }

  /** A request stopped by a guardrail never produces a trace; keep a value-free record of it. */
  recordBlocked(variant: string, report: GuardReport, owner = ""): BlockedRequest {
    const b: BlockedRequest = {
      id: this.nextId++,
      ts: new Date().toISOString(),
      variant,
      blockedBy: report.blockedBy,
      findings: report.totalFindings,
      byCategory: { ...report.byCategory }
    };
    this.by.set(b, owner);
    this.blocked.push(b);
    if (this.blocked.length > this.capacity) this.blocked.splice(0, this.blocked.length - this.capacity);
    return b;
  }

  clear(): void {
    this.runs = [];
    this.blocked = [];
  }

  /** All runs, or one person's */
  snapshot(limit = 50, owner?: string) {
    const mine = <T extends RunMetrics | BlockedRequest>(list: T[]) => (owner === undefined ? list : list.filter((x) => this.by.get(x) === owner));
    const runs = mine(this.runs);
    const blocked = mine(this.blocked);
    const byVariant: Record<string, VariantSummary> = {};
    for (const v of ["v1", "v2", "v3"] as const) {
      const rs = runs.filter((r) => r.variant === v);
      if (rs.length) byVariant[v] = summarize(rs);
    }
    const findingsByCategory: Record<string, number> = {};
    const add = (cats: Record<string, number>) => {
      for (const [k, v] of Object.entries(cats)) findingsByCategory[k] = (findingsByCategory[k] ?? 0) + v;
    };
    for (const r of runs) add(r.guardrails.byCategory);
    for (const b of blocked) add(b.byCategory);
    return {
      capacity: this.capacity,
      total: runs.length,
      guardrails: {
        blockedRequests: blocked.length,
        runsWithFindings: runs.filter((r) => r.guardrails.findings > 0).length,
        findingsByCategory,
        recentBlocked: blocked.slice(-10)
      },
      summary: summarize(runs),
      byVariant,
      runs: runs.slice(-Math.max(1, Math.min(limit, this.capacity)))
    };
  }
}
