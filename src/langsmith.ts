// SPDX-License-Identifier: AGPL-3.0-only
import crypto from "node:crypto";
import { LangSmithConfig, LangSmithSpanSummary, LangSmithTraceReport, WireTrace } from "./types.js";

interface LangSmithRunPayload {
  id: string;
  trace_id: string;
  parent_run_id?: string;
  name: string;
  run_type: "chain" | "tool" | "retriever" | "llm" | "parser";
  inputs: Record<string, unknown>;
  outputs?: Record<string, unknown>;
  start_time: string;
  end_time: string;
  session_name: string;
  extra?: Record<string, unknown>;
  error?: string;
}

export function getLangSmithEnvStatus() {
  const apiKey = process.env.LANGSMITH_API_KEY || "";
  const enabled = process.env.LANGSMITH_TRACING === "true";
  const project = process.env.LANGSMITH_PROJECT || "cloak-superharness";
  const endpoint = (process.env.LANGSMITH_ENDPOINT || "https://api.smith.langchain.com").replace(/\/+$/, "");
  return {
    enabled,
    hasEnvKey: Boolean(apiKey),
    project,
    endpoint
  };
}

function resolveLangSmithConfig(cfg?: LangSmithConfig) {
  const env = getLangSmithEnvStatus();
  const apiKey = cfg?.apiKey?.trim() || process.env.LANGSMITH_API_KEY || "";
  const enabled = cfg?.enabled ?? env.enabled;
  const project = cfg?.project?.trim() || env.project;
  const endpoint = (cfg?.endpoint?.trim() || env.endpoint).replace(/\/+$/, "");
  return { enabled, apiKey, project, endpoint };
}

function isoOffset(baseMs: number, offsetMs: number): string {
  return new Date(baseMs + Math.max(0, offsetMs)).toISOString();
}

async function postLangSmithRuns(
  runs: LangSmithRunPayload[],
  endpoint: string,
  apiKey: string
): Promise<{ ok: boolean; error?: string }> {
  try {
    const [root, ...children] = runs;
    const headers = {
      "content-type": "application/json",
      "x-api-key": apiKey
    };
    const rootRes = await fetch(`${endpoint}/runs`, {
      method: "POST",
      headers,
      body: JSON.stringify(root),
      signal: AbortSignal.timeout(5000)
    });
    if (!rootRes.ok) {
      const txt = await rootRes.text().catch(() => "");
      return { ok: false, error: `LangSmith root POST failed (${rootRes.status}): ${txt.slice(0, 200)}` };
    }
    if (children.length > 0) {
      const childResults = await Promise.all(
        children.map((c) =>
          fetch(`${endpoint}/runs`, {
            method: "POST",
            headers,
            body: JSON.stringify(c),
            signal: AbortSignal.timeout(5000)
          })
        )
      );
      const failed = childResults.find((r) => !r.ok);
      if (failed) {
        return { ok: false, error: `LangSmith child POST failed (${failed.status})` };
      }
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Build and optionally emit privacy-safe LangSmith spans for a pipeline run.
 * Only cloaked payloads, synthetic tokens, concept counts, and timings are included — never raw PII.
 */
export async function tracePipelineWithLangSmith(
  trace: WireTrace,
  meta: {
    vaultEpoch: string;
    vaultSize: number;
    sheetCount: number;
    rowCount?: number;
    cfg?: LangSmithConfig;
  }
): Promise<LangSmithTraceReport> {
  const { enabled, apiKey, project, endpoint } = resolveLangSmithConfig(meta.cfg);
  const traceId = crypto.randomUUID();
  const endMs = Date.now();
  const totalMs = Math.max(1, trace.timingsMs.total);
  const startMs = endMs - totalMs;

  const cloakEnd = trace.timingsMs.profileAndCloak;
  const retrieveEnd = cloakEnd + trace.timingsMs.retrieve;
  const llmEnd = retrieveEnd + trace.timingsMs.llmCall;
  const decodeEnd = llmEnd + trace.timingsMs.decode;

  const spans: LangSmithSpanSummary[] = [
    {
      name: "1_profile_and_cloak",
      runType: "tool",
      durationMs: trace.timingsMs.profileAndCloak,
      inputs: {
        variant: trace.variant,
        sheetCount: meta.sheetCount,
        rowCount: meta.rowCount ?? null,
        vaultEpoch: meta.vaultEpoch
      },
      outputs: {
        vaultSize: meta.vaultSize,
        columnCount: trace.columns.length,
        columnConcepts: trace.columns.map((c) => ({
          name: c.name,
          concept: c.concept,
          handling: c.handling,
          action: c.action,
          confidence: c.confidence
        })),
        auditSummary: trace.auditSummary,
        reviewCount: trace.reviewItems.length
      }
    },
    {
      name: "2_retrieve_cloaked_context",
      runType: "retriever",
      durationMs: trace.timingsMs.retrieve,
      inputs: {
        cloakedQuery: trace.cloakedQuery,
        prunedColumns: trace.prunedColumns
      },
      outputs: {
        retrievedRowIndices: trace.retrievedRowIndices,
        retrievedCount: trace.retrievedRowIndices.length,
        cacheStatus: trace.cacheStatus,
        entityGraphSummary: trace.entityGraphSummary ?? null
      }
    },
    {
      name: "3_cloaked_llm_call",
      runType: "llm",
      durationMs: trace.timingsMs.llmCall,
      inputs: {
        provider: trace.provider,
        model: trace.model,
        outboundPayload: trace.outboundPayload
      },
      outputs: {
        rawCloakedResponse: trace.rawModelResponse,
        citations: trace.citations
      }
    },
    {
      name: "4_decode_and_verify",
      runType: "parser",
      durationMs: trace.timingsMs.decode,
      inputs: {
        rawCloakedLength: trace.rawModelResponse.length
      },
      outputs: {
        restoredLength: trace.restoredResponse.length,
        residualFakeWarnings: trace.residualFakeWarnings
      }
    }
  ];

  const rootSummary: LangSmithSpanSummary = {
    name: `cloak_pipeline_${trace.variant}`,
    runType: "chain",
    durationMs: trace.timingsMs.total,
    inputs: {
      variant: trace.variant,
      cloakedQuery: trace.cloakedQuery,
      vaultEpoch: meta.vaultEpoch
    },
    outputs: {
      cacheStatus: trace.cacheStatus,
      timingsMs: trace.timingsMs,
      citations: trace.citations,
      residualFakeWarnings: trace.residualFakeWarnings,
      vaultSize: meta.vaultSize
    }
  };

  if (!enabled) {
    return {
      enabled: false,
      traced: false,
      traceId,
      project,
      endpoint,
      spans: [rootSummary, ...spans]
    };
  }

  if (!apiKey) {
    return {
      enabled: true,
      traced: false,
      traceId,
      project,
      endpoint,
      error: "LangSmith tracing is enabled, but LANGSMITH_API_KEY is missing.",
      spans: [rootSummary, ...spans]
    };
  }

  const offsets: Array<[number, number]> = [
    [0, cloakEnd],
    [cloakEnd, retrieveEnd],
    [retrieveEnd, llmEnd],
    [llmEnd, decodeEnd]
  ];

  const runs: LangSmithRunPayload[] = [
    {
      id: traceId,
      trace_id: traceId,
      name: rootSummary.name,
      run_type: "chain",
      inputs: rootSummary.inputs,
      outputs: rootSummary.outputs,
      start_time: isoOffset(startMs, 0),
      end_time: isoOffset(startMs, totalMs),
      session_name: project,
      extra: { metadata: { privacyMode: "cloaked-only", variant: trace.variant, vaultEpoch: meta.vaultEpoch } }
    },
    ...spans.map((s, idx) => ({
      id: crypto.randomUUID(),
      trace_id: traceId,
      parent_run_id: traceId,
      name: s.name,
      run_type: s.runType,
      inputs: s.inputs,
      outputs: s.outputs,
      start_time: isoOffset(startMs, offsets[idx][0]),
      end_time: isoOffset(startMs, offsets[idx][1]),
      session_name: project
    }))
  ];

  const postRes = await postLangSmithRuns(runs, endpoint, apiKey);
  return {
    enabled: true,
    traced: postRes.ok,
    traceId,
    project,
    endpoint,
    error: postRes.error,
    spans: [rootSummary, ...spans]
  };
}

/**
 * Emit privacy-safe LangSmith trace for an Encode -> Decode data round-trip observability check.
 */
export async function traceRoundtripWithLangSmith(
  summary: {
    vaultEpoch: string;
    vaultSize: number;
    sheets: Array<{
      sheetName: string;
      rowCount: number;
      chunkCount: number;
      encodeMs: number;
      decodeMs: number;
      integrity: string;
      integrityOk: boolean;
      restoredCells: number;
      exactMatchCells: number;
      oneWayCells: number;
      mismatchedCells: number;
      unknownTokens: unknown[];
      residualWarnings: unknown[];
      columns: unknown[];
    }>;
  },
  cfg?: LangSmithConfig
): Promise<LangSmithTraceReport> {
  const { enabled, apiKey, project, endpoint } = resolveLangSmithConfig(cfg);
  const traceId = crypto.randomUUID();
  const totalEncode = summary.sheets.reduce((s, x) => s + x.encodeMs, 0);
  const totalDecode = summary.sheets.reduce((s, x) => s + x.decodeMs, 0);
  const totalMs = Math.max(1, Number((totalEncode + totalDecode).toFixed(2)));
  const endMs = Date.now();
  const startMs = endMs - totalMs;

  const spans: LangSmithSpanSummary[] = [
    {
      name: "cloak_roundtrip_encode_decode",
      runType: "chain",
      durationMs: totalMs,
      inputs: {
        vaultEpoch: summary.vaultEpoch,
        sheetCount: summary.sheets.length,
        totalRows: summary.sheets.reduce((s, x) => s + x.rowCount, 0)
      },
      outputs: {
        vaultSize: summary.vaultSize,
        sheets: summary.sheets.map((s) => ({
          sheetName: s.sheetName,
          rowCount: s.rowCount,
          encodeMs: s.encodeMs,
          decodeMs: s.decodeMs,
          integrity: s.integrity,
          integrityOk: s.integrityOk,
          restoredCells: s.restoredCells,
          exactMatchCells: s.exactMatchCells,
          oneWayCells: s.oneWayCells,
          mismatchedCells: s.mismatchedCells,
          unknownTokensCount: s.unknownTokens.length,
          residualWarningsCount: s.residualWarnings.length
        }))
      }
    }
  ];

  if (!enabled || !apiKey) {
    return {
      enabled,
      traced: false,
      traceId,
      project,
      endpoint,
      error: enabled && !apiKey ? "LangSmith tracing is enabled, but LANGSMITH_API_KEY is missing." : undefined,
      spans
    };
  }

  const postRes = await postLangSmithRuns(
    [
      {
        id: traceId,
        trace_id: traceId,
        name: spans[0].name,
        run_type: "chain",
        inputs: spans[0].inputs,
        outputs: spans[0].outputs,
        start_time: isoOffset(startMs, 0),
        end_time: isoOffset(startMs, totalMs),
        session_name: project,
        extra: { metadata: { privacyMode: "cloaked-only", flow: "encode-decode-roundtrip" } }
      }
    ],
    endpoint,
    apiKey
  );

  return {
    enabled: true,
    traced: postRes.ok,
    traceId,
    project,
    endpoint,
    error: postRes.error,
    spans
  };
}
