// SPDX-License-Identifier: AGPL-3.0-only
import crypto from "node:crypto";
import { LangfuseConfig, LangfuseTraceReport, WireTrace } from "./types.js";
import { trimTrailingSlashes } from "./text-util.js";

type OtelAttrValue =
  | { stringValue: string }
  | { intValue: string }
  | { doubleValue: number }
  | { boolValue: boolean };

interface OtelAttribute {
  key: string;
  value: OtelAttrValue;
}

interface OtelSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtelAttribute[];
  status: { code: number; message?: string };
}

export function getLangfuseEnvStatus() {
  const publicKey = process.env.LANGFUSE_PUBLIC_KEY || "";
  const secretKey = process.env.LANGFUSE_SECRET_KEY || "";
  const hasEnvKeys = Boolean(publicKey && secretKey);
  const enabled =
    process.env.LANGFUSE_ENABLED === "true" ||
    (process.env.LANGFUSE_ENABLED !== "false" && hasEnvKeys);
  const baseUrl = trimTrailingSlashes(process.env.LANGFUSE_BASE_URL || "https://cloud.langfuse.com");
  return {
    enabled,
    hasEnvKeys,
    baseUrl
  };
}

function resolveLangfuseConfig(cfg?: LangfuseConfig) {
  const env = getLangfuseEnvStatus();
  const publicKey = cfg?.publicKey?.trim() || process.env.LANGFUSE_PUBLIC_KEY || "";
  const secretKey = cfg?.secretKey?.trim() || process.env.LANGFUSE_SECRET_KEY || "";
  const baseUrl = trimTrailingSlashes(cfg?.baseUrl?.trim() || env.baseUrl);
  const enabled = cfg?.enabled ?? env.enabled;
  return { enabled, publicKey, secretKey, baseUrl };
}

function toNano(ms: number): string {
  return (BigInt(Math.max(0, Math.round(ms))) * 1_000_000n).toString();
}

function strAttr(key: string, value: string): OtelAttribute {
  return { key, value: { stringValue: value } };
}

function intAttr(key: string, value: number): OtelAttribute {
  return { key, value: { intValue: String(Math.round(value)) } };
}

function extractTokenCounts(usage?: Record<string, unknown>): { inputTokens?: number; outputTokens?: number } {
  if (!usage) return {};
  const inputRaw = usage.prompt_tokens ?? usage.input_tokens ?? usage.prompt_tokens_est;
  const outputRaw = usage.completion_tokens ?? usage.output_tokens;
  const inputTokens = typeof inputRaw === "number" && Number.isFinite(inputRaw) ? inputRaw : undefined;
  const outputTokens = typeof outputRaw === "number" && Number.isFinite(outputRaw) ? outputRaw : undefined;
  return { inputTokens, outputTokens };
}

async function sendToLangfuse(
  baseUrl: string,
  publicKey: string,
  secretKey: string,
  traceId: string,
  otlpSpans: OtelSpan[],
  observations: LangfuseTraceReport["observations"],
  baseMs: number,
  offsets: Array<[number, number]>,
  sessionId: string
): Promise<{ ok: boolean; mode: "otlp" | "legacy-ingestion"; error?: string }> {
  const auth = Buffer.from(`${publicKey}:${secretKey}`).toString("base64");
  const headers = {
    "content-type": "application/json",
    authorization: `Basic ${auth}`
  };

  const otlpPayload = {
    resourceSpans: [
      {
        resource: {
          attributes: [
            strAttr("service.name", "cloak-superharness"),
            strAttr("service.version", "0.1.0"),
            strAttr("deployment.environment", process.env.NODE_ENV || "local")
          ]
        },
        scopeSpans: [
          {
            scope: { name: "cloak-superharness", version: "0.1.0" },
            spans: otlpSpans
          }
        ]
      }
    ]
  };

  try {
    const res = await fetch(`${baseUrl}/api/public/otel/v1/traces`, {
      method: "POST",
      headers,
      body: JSON.stringify(otlpPayload),
      signal: AbortSignal.timeout(5000)
    });

    if (res.ok) {
      return { ok: true, mode: "otlp" };
    }

    // Fallback to legacy batch ingestion for older self-hosted v2 Langfuse servers
    if (res.status === 404) {
      const rootObs = observations[0];
      const batch = [
        {
          id: crypto.randomUUID(),
          type: "trace-create",
          timestamp: new Date(baseMs).toISOString(),
          body: {
            id: traceId,
            name: rootObs.name,
            sessionId,
            input: rootObs.input,
            output: rootObs.output,
            metadata: { privacyMode: "cloaked-only" }
          }
        },
        ...observations.slice(1).map((obs, idx) => {
          const [sOff, eOff] = offsets[idx + 1] ?? [0, obs.durationMs];
          const isGen = obs.type === "generation";
          return {
            id: crypto.randomUUID(),
            type: isGen ? "generation-create" : "span-create",
            timestamp: new Date(baseMs + sOff).toISOString(),
            body: {
              id: crypto.randomUUID(),
              traceId,
              name: obs.name,
              startTime: new Date(baseMs + sOff).toISOString(),
              endTime: new Date(baseMs + eOff).toISOString(),
              input: obs.input,
              output: obs.output
            }
          };
        })
      ];

      const legacyRes = await fetch(`${baseUrl}/api/public/ingestion`, {
        method: "POST",
        headers,
        body: JSON.stringify({ batch }),
        signal: AbortSignal.timeout(5000)
      });
      if (legacyRes.ok) {
        return { ok: true, mode: "legacy-ingestion" };
      }
      const errTxt = await legacyRes.text().catch(() => "");
      return {
        ok: false,
        mode: "legacy-ingestion",
        error: `Langfuse ingestion failed (${legacyRes.status}): ${errTxt.slice(0, 200)}`
      };
    }

    const errTxt = await res.text().catch(() => "");
    return {
      ok: false,
      mode: "otlp",
      error: `Langfuse OTLP POST failed (${res.status}): ${errTxt.slice(0, 200)}`
    };
  } catch (err) {
    return {
      ok: false,
      mode: "otlp",
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

/**
 * Build and optionally emit privacy-safe Langfuse OpenTelemetry observations for an agent pipeline run.
 * Strictly sends cloaked payloads, synthetic tokens, concept counts, and timings — never raw PII.
 */
export async function tracePipelineWithLangfuse(
  trace: WireTrace,
  meta: {
    vaultEpoch: string;
    vaultSize: number;
    sheetCount: number;
    rowCount?: number;
    cfg?: LangfuseConfig;
  }
): Promise<LangfuseTraceReport> {
  const { enabled, publicKey, secretKey, baseUrl } = resolveLangfuseConfig(meta.cfg);
  const traceId = crypto.randomBytes(16).toString("hex");
  const rootSpanId = crypto.randomBytes(8).toString("hex");

  const totalMs = Math.max(1, trace.timingsMs.total);
  const endMs = Date.now();
  const startMs = endMs - totalMs;

  const cloakEnd = trace.timingsMs.profileAndCloak;
  const retrieveEnd = cloakEnd + trace.timingsMs.retrieve;
  const llmEnd = retrieveEnd + trace.timingsMs.llmCall;
  const decodeEnd = llmEnd + trace.timingsMs.decode;
  const offsets: Array<[number, number]> = [
    [0, totalMs],
    [0, cloakEnd],
    [cloakEnd, retrieveEnd],
    [retrieveEnd, llmEnd],
    [llmEnd, decodeEnd]
  ];

  const { inputTokens, outputTokens } = extractTokenCounts(trace.tokenUsage);

  const observations: LangfuseTraceReport["observations"] = [
    {
      name: `cloak_agent_${trace.variant}`,
      type: "agent",
      durationMs: trace.timingsMs.total,
      input: {
        variant: trace.variant,
        cloakedQuery: trace.cloakedQuery,
        vaultEpoch: meta.vaultEpoch,
        sheetCount: meta.sheetCount,
        rowCount: meta.rowCount ?? null
      },
      output: {
        cacheStatus: trace.cacheStatus,
        timingsMs: trace.timingsMs,
        citations: trace.citations,
        residualFakeWarnings: trace.residualFakeWarnings,
        vaultSize: meta.vaultSize
      }
    },
    {
      name: "1_profile_and_cloak",
      type: "tool",
      durationMs: trace.timingsMs.profileAndCloak,
      input: {
        variant: trace.variant,
        sheetCount: meta.sheetCount,
        rowCount: meta.rowCount ?? null,
        vaultEpoch: meta.vaultEpoch
      },
      output: {
        vaultSize: meta.vaultSize,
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
      type: "retriever",
      durationMs: trace.timingsMs.retrieve,
      input: {
        cloakedQuery: trace.cloakedQuery,
        prunedColumns: trace.prunedColumns
      },
      output: {
        retrievedRowIndices: trace.retrievedRowIndices,
        retrievedCount: trace.retrievedRowIndices.length,
        cacheStatus: trace.cacheStatus,
        entityGraphSummary: trace.entityGraphSummary ?? null
      }
    },
    {
      name: "3_cloaked_llm_generation",
      type: "generation",
      durationMs: trace.timingsMs.llmCall,
      input: {
        provider: trace.provider,
        model: trace.model,
        outboundPayload: trace.outboundPayload
      },
      output: {
        rawCloakedResponse: trace.rawModelResponse,
        citations: trace.citations,
        tokenUsage: trace.tokenUsage ?? null
      }
    },
    {
      name: "4_decode_and_verify",
      type: "guardrail",
      durationMs: trace.timingsMs.decode,
      input: {
        rawCloakedLength: trace.rawModelResponse.length
      },
      output: {
        restoredLength: trace.restoredResponse.length,
        residualFakeWarnings: trace.residualFakeWarnings
      }
    }
  ];

  if (!enabled) {
    return {
      enabled: false,
      traced: false,
      traceId,
      baseUrl,
      mode: "local-preview",
      observations
    };
  }

  if (!publicKey || !secretKey) {
    return {
      enabled: true,
      traced: false,
      traceId,
      baseUrl,
      mode: "local-preview",
      error: "Langfuse tracing is enabled, but LANGFUSE_PUBLIC_KEY or LANGFUSE_SECRET_KEY is missing.",
      observations
    };
  }

  const otlpSpans: OtelSpan[] = observations.map((obs, idx) => {
    const isRoot = idx === 0;
    const spanId = isRoot ? rootSpanId : crypto.randomBytes(8).toString("hex");
    const [sOff, eOff] = offsets[idx];
    const attrs: OtelAttribute[] = [
      strAttr("langfuse.observation.type", obs.type),
      strAttr("langfuse.observation.input", JSON.stringify(obs.input)),
      strAttr("langfuse.observation.output", JSON.stringify(obs.output)),
      strAttr("langfuse.observation.metadata.privacyMode", "cloaked-only"),
      strAttr("langfuse.observation.metadata.variant", trace.variant)
    ];

    if (isRoot) {
      attrs.push(
        strAttr("langfuse.trace.name", obs.name),
        strAttr("langfuse.trace.session.id", meta.vaultEpoch),
        strAttr("langfuse.trace.input", JSON.stringify(obs.input)),
        strAttr("langfuse.trace.output", JSON.stringify(obs.output))
      );
    }

    if (obs.type === "generation") {
      attrs.push(
        strAttr("gen_ai.provider.name", trace.provider),
        strAttr("gen_ai.request.model", trace.model)
      );
      if (inputTokens !== undefined) attrs.push(intAttr("gen_ai.usage.input_tokens", inputTokens));
      if (outputTokens !== undefined) attrs.push(intAttr("gen_ai.usage.output_tokens", outputTokens));
    }

    return {
      traceId,
      spanId,
      ...(isRoot ? {} : { parentSpanId: rootSpanId }),
      name: obs.name,
      kind: isRoot ? 1 : obs.type === "generation" ? 3 : 1,
      startTimeUnixNano: toNano(startMs + sOff),
      endTimeUnixNano: toNano(startMs + Math.max(sOff + 1, eOff)),
      attributes: attrs,
      status: { code: 1 }
    };
  });

  const sendRes = await sendToLangfuse(
    baseUrl,
    publicKey,
    secretKey,
    traceId,
    otlpSpans,
    observations,
    startMs,
    offsets,
    meta.vaultEpoch
  );

  return {
    enabled: true,
    traced: sendRes.ok,
    traceId,
    baseUrl,
    traceUrl: sendRes.ok ? `${baseUrl}/trace/${traceId}` : undefined,
    mode: sendRes.mode,
    error: sendRes.error,
    observations
  };
}

/**
 * Emit privacy-safe Langfuse trace for Encode -> Decode data round-trip observability.
 */
export async function traceRoundtripWithLangfuse(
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
    }>;
  },
  cfg?: LangfuseConfig
): Promise<LangfuseTraceReport> {
  const { enabled, publicKey, secretKey, baseUrl } = resolveLangfuseConfig(cfg);
  const traceId = crypto.randomBytes(16).toString("hex");
  const rootSpanId = crypto.randomBytes(8).toString("hex");

  const totalEncode = summary.sheets.reduce((s, x) => s + x.encodeMs, 0);
  const totalDecode = summary.sheets.reduce((s, x) => s + x.decodeMs, 0);
  const totalMs = Math.max(1, Number((totalEncode + totalDecode).toFixed(2)));
  const endMs = Date.now();
  const startMs = endMs - totalMs;

  const observations: LangfuseTraceReport["observations"] = [
    {
      name: "cloak_roundtrip_encode_decode",
      type: "chain",
      durationMs: totalMs,
      input: {
        vaultEpoch: summary.vaultEpoch,
        sheetCount: summary.sheets.length,
        totalRows: summary.sheets.reduce((s, x) => s + x.rowCount, 0)
      },
      output: {
        vaultSize: summary.vaultSize,
        allIntegrityOk: summary.sheets.every((s) => s.integrityOk),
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
    },
    {
      name: "encode_cloak_table",
      type: "tool",
      durationMs: Number(totalEncode.toFixed(2)),
      input: { sheetCount: summary.sheets.length, vaultEpoch: summary.vaultEpoch },
      output: {
        vaultSize: summary.vaultSize,
        integrities: summary.sheets.map((s) => ({ sheetName: s.sheetName, integrity: s.integrity }))
      }
    },
    {
      name: "decode_verify_payload",
      type: "guardrail",
      durationMs: Number(totalDecode.toFixed(2)),
      input: { sheetCount: summary.sheets.length },
      output: {
        allIntegrityOk: summary.sheets.every((s) => s.integrityOk),
        totalRestoredCells: summary.sheets.reduce((s, x) => s + x.restoredCells, 0),
        totalMismatchedCells: summary.sheets.reduce((s, x) => s + x.mismatchedCells, 0)
      }
    }
  ];

  if (!enabled || !publicKey || !secretKey) {
    return {
      enabled,
      traced: false,
      traceId,
      baseUrl,
      mode: "local-preview",
      error:
        enabled && (!publicKey || !secretKey)
          ? "Langfuse tracing is enabled, but LANGFUSE_PUBLIC_KEY or LANGFUSE_SECRET_KEY is missing."
          : undefined,
      observations
    };
  }

  const offsets: Array<[number, number]> = [
    [0, totalMs],
    [0, totalEncode],
    [totalEncode, totalMs]
  ];

  const otlpSpans: OtelSpan[] = observations.map((obs, idx) => {
    const isRoot = idx === 0;
    const spanId = isRoot ? rootSpanId : crypto.randomBytes(8).toString("hex");
    const [sOff, eOff] = offsets[idx];
    const attrs: OtelAttribute[] = [
      strAttr("langfuse.observation.type", obs.type),
      strAttr("langfuse.observation.input", JSON.stringify(obs.input)),
      strAttr("langfuse.observation.output", JSON.stringify(obs.output)),
      strAttr("langfuse.observation.metadata.privacyMode", "cloaked-only")
    ];
    if (isRoot) {
      attrs.push(
        strAttr("langfuse.trace.name", obs.name),
        strAttr("langfuse.trace.session.id", summary.vaultEpoch)
      );
    }
    return {
      traceId,
      spanId,
      ...(isRoot ? {} : { parentSpanId: rootSpanId }),
      name: obs.name,
      kind: 1,
      startTimeUnixNano: toNano(startMs + sOff),
      endTimeUnixNano: toNano(startMs + Math.max(sOff + 1, eOff)),
      attributes: attrs,
      status: { code: 1 }
    };
  });

  const sendRes = await sendToLangfuse(
    baseUrl,
    publicKey,
    secretKey,
    traceId,
    otlpSpans,
    observations,
    startMs,
    offsets,
    summary.vaultEpoch
  );

  return {
    enabled: true,
    traced: sendRes.ok,
    traceId,
    baseUrl,
    traceUrl: sendRes.ok ? `${baseUrl}/trace/${traceId}` : undefined,
    mode: sendRes.mode,
    error: sendRes.error,
    observations
  };
}

/** Gateway call as the traffic view records it (stand-in text only) */
export interface GatewayCallTraceInput {
  id: string;
  at: string;
  api: string;
  keyName?: string;
  connectionName?: string;
  model?: string;
  stream: boolean;
  status: string;
  httpStatus: number;
  error?: string;
  blockedBy?: string;
  replaced: number;
  ms: number;
  cloakMs?: number;
  providerMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  sent?: string;
  reply?: string;
}

/**
 * One gateway call as a Langfuse trace: the call, the cloaking step and the provider generation.
 * Only stand-in text, counts and timings are sent. Does nothing unless Langfuse is set up.
 */
export async function traceGatewayCallWithLangfuse(call: GatewayCallTraceInput): Promise<{ traced: boolean; traceUrl?: string; error?: string }> {
  const { enabled, publicKey, secretKey, baseUrl } = resolveLangfuseConfig();
  if (!enabled || !publicKey || !secretKey) return { traced: false };
  const traceId = crypto.randomBytes(16).toString("hex");
  const rootSpanId = crypto.randomBytes(8).toString("hex");
  const startMs = Date.parse(call.at);
  const cloakMs = call.cloakMs ?? 0;
  const providerMs = call.providerMs ?? Math.max(0, call.ms - cloakMs);
  const failed = call.status !== "ok";
  const meta = { privacyMode: "cloaked-only", api: call.api, key: call.keyName ?? "", provider: call.connectionName ?? "", status: call.status, httpStatus: call.httpStatus };
  const observations: LangfuseTraceReport["observations"] = [
    {
      name: "cloak_gateway_call",
      type: "chain",
      durationMs: call.ms,
      input: { model: call.model, provider: call.connectionName, valuesHidden: call.replaced, sent: call.sent ?? "" },
      output: failed ? { status: call.status, error: call.error ?? call.blockedBy ?? "" } : { status: call.status, reply: call.reply ?? "" }
    },
    { name: "cloak_request", type: "tool", durationMs: cloakMs, input: { api: call.api }, output: { valuesHidden: call.replaced, blockedBy: call.blockedBy ?? null } },
    { name: "provider_call", type: "generation", durationMs: providerMs, input: { model: call.model, sent: call.sent ?? "" }, output: { reply: call.reply ?? "", error: call.error ?? null } }
  ];
  const offsets: Array<[number, number]> = [
    [0, call.ms],
    [0, cloakMs],
    [cloakMs, cloakMs + providerMs]
  ];
  const spans: OtelSpan[] = observations.map((obs, idx) => {
    const isRoot = idx === 0;
    const [sOff, eOff] = offsets[idx];
    const attrs: OtelAttribute[] = [
      strAttr("langfuse.observation.type", obs.type),
      strAttr("langfuse.observation.input", JSON.stringify(obs.input)),
      strAttr("langfuse.observation.output", JSON.stringify(obs.output)),
      strAttr("langfuse.observation.metadata.privacyMode", "cloaked-only")
    ];
    if (isRoot) {
      attrs.push(strAttr("langfuse.trace.name", "cloak_gateway_call"), strAttr("langfuse.trace.session.id", call.keyName ?? "gateway"), strAttr("langfuse.trace.metadata", JSON.stringify(meta)));
    }
    if (obs.type === "generation") {
      if (call.model) attrs.push(strAttr("langfuse.observation.model.name", call.model), strAttr("gen_ai.request.model", call.model));
      if (call.inputTokens !== undefined) attrs.push(intAttr("gen_ai.usage.input_tokens", call.inputTokens));
      if (call.outputTokens !== undefined) attrs.push(intAttr("gen_ai.usage.output_tokens", call.outputTokens));
    }
    return {
      traceId,
      spanId: isRoot ? rootSpanId : crypto.randomBytes(8).toString("hex"),
      ...(isRoot ? {} : { parentSpanId: rootSpanId }),
      name: obs.name,
      kind: 1,
      startTimeUnixNano: toNano(startMs + sOff),
      endTimeUnixNano: toNano(startMs + Math.max(sOff + 1, eOff)),
      attributes: attrs,
      status: failed && idx !== 1 ? { code: 2, message: call.error ?? call.status } : { code: 1 }
    };
  });
  const sent = await sendToLangfuse(baseUrl, publicKey, secretKey, traceId, spans, observations, startMs, offsets, call.keyName ?? "gateway");
  return sent.ok ? { traced: true, traceUrl: `${baseUrl}/trace/${traceId}` } : { traced: false, error: sent.error };
}
