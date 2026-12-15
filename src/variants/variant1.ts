// SPDX-License-Identifier: AGPL-3.0-only
import { SwaparangState, hmacKey } from "../cache.js";
import { SwaparangEngine } from "../engine.js";
import { decodeAnswer } from "../decoder.js";
import { encodePrompt, encodeText } from "../encoder.js";
import { callLlmProvider } from "../providers.js";
import { ProviderConfig, SheetTable, WireTrace } from "../types.js";
import { bm25RankRows, pruneColumnsForQuery } from "./shared.js";

const SYSTEM_BLOCK_V1 = [
  "You are an analytical assistant operating on pseudonymised enterprise data.",
  "Every sensitive name, email, phone, address, ID, and financial token has been deterministically replaced with synthetic tokens.",
  "Answer the user's question accurately using ONLY the provided cloaked records.",
  "Preserve all synthetic tokens, IDs, emails, and row tags like [R1] verbatim in your reply so the local vault can restore them."
].join(" ");

export async function runVariant1(
  tables: SheetTable[],
  userQuery: string,
  provider: ProviderConfig,
  state: SwaparangState,
  opts?: { topK?: number }
): Promise<WireTrace> {
  const t0 = performance.now();
  const engine = new SwaparangEngine(state);
  const primary = tables[0] ?? { sheetName: "Sheet1", headers: [], rows: [] };
  const cloaked = await engine.cloakTable(primary, { enableHybridSemantic: false });

  // Cloak the user prompt BEFORE retrieval so real PII never hits search or LLM
  const { cloaked: cloakedQuery } = await encodeText(userQuery, state);
  const t1 = performance.now();

  const prunedColumns = pruneColumnsForQuery(cloakedQuery, cloaked.columns);
  const ranked = bm25RankRows(cloakedQuery, cloaked.cloakedRows, cloaked.columns.map((c) => c.name), opts?.topK ?? 6);
  const retrievedRowIndices = ranked.map((r) => r.rowIndex);

  const contextLines = retrievedRowIndices.map((idx) => {
    const row = cloaked.cloakedRows[idx];
    const projected: Record<string, unknown> = {};
    for (const col of prunedColumns) projected[col] = row[col];
    return `[R${idx + 1}] ${JSON.stringify(projected)}`;
  });

  const cloakedDataBlock = [
    `Retrieved Cloaked Rows (${contextLines.length} of ${cloaked.cloakedRows.length}):`,
    ...contextLines,
    "",
    `User Question: ${cloakedQuery}`
  ].join("\n");

  const promptRes = encodePrompt(SYSTEM_BLOCK_V1, cloakedDataBlock, state);
  const t2 = performance.now();

  const answerKey = hmacKey(`v1-ans-${state.vault.epoch}`, `${provider.provider}:${provider.model}:${promptRes.promptHash}`);
  const cachedRestored = state.answerCache.get(answerKey, state.vault.epoch);

  let rawModelResponse = "";
  let outboundPayload: unknown = { cached: true, promptHash: promptRes.promptHash };
  let answerCacheHit = false;
  let tokenUsage: Record<string, unknown> | undefined;

  if (cachedRestored) {
    answerCacheHit = true;
    rawModelResponse = "[Served from Answer Cache — no outbound LLM call]";
  } else {
    const callRes = await callLlmProvider(provider, promptRes.systemPrompt, promptRes.userPrompt);
    rawModelResponse = callRes.rawText;
    outboundPayload = callRes.outboundRequest;
    tokenUsage = callRes.usage;
  }

  const t3 = performance.now();

  let restoredResponse: string;
  let residualWarnings: string[] = [];
  if (answerCacheHit && cachedRestored) {
    restoredResponse = cachedRestored;
  } else {
    const dec = decodeAnswer(rawModelResponse, state, { allowHybridFuzzy: false });
    restoredResponse = dec.restored;
    residualWarnings = dec.residualWarnings;
    state.answerCache.set(answerKey, state.vault.epoch, restoredResponse);
  }
  const t4 = performance.now();

  const citations = [...restoredResponse.matchAll(/\[R(\d+)\]/g)].map((m) => ({
    tag: m[0],
    rowIndex: Number(m[1]) - 1,
    sheet: primary.sheetName
  }));

  return {
    variant: "v1",
    provider: provider.provider,
    model: provider.model,
    cloakedQuery,
    retrievedRowIndices,
    prunedColumns,
    outboundPayload,
    rawModelResponse,
    restoredResponse,
    cacheStatus: {
      promptCacheHit: promptRes.cacheHit,
      answerCacheHit,
      cacheReason: answerCacheHit
        ? "Exact byte-hash answer cache hit"
        : promptRes.cacheHit
        ? "Exact prompt prefix cache hit"
        : "Fresh cloaked execution"
    },
    citations,
    residualFakeWarnings: residualWarnings,
    timingsMs: {
      profileAndCloak: Number((t1 - t0).toFixed(2)),
      retrieve: Number((t2 - t1).toFixed(2)),
      llmCall: Number((t3 - t2).toFixed(2)),
      decode: Number((t4 - t3).toFixed(2)),
      total: Number((t4 - t0).toFixed(2))
    },
    auditSummary: state.audit.aggregated(),
    reviewItems: cloaked.reviewItems,
    columns: cloaked.columns,
    tokenUsage
  };
}
