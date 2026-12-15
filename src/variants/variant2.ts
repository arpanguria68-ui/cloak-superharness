// SPDX-License-Identifier: AGPL-3.0-only
import { SwaparangState, hmacKey } from "../cache.js";
import { SwaparangEngine } from "../engine.js";
import { decodeAnswer } from "../decoder.js";
import { encodePrompt, encodeText } from "../encoder.js";
import { callLlmProvider } from "../providers.js";
import { ProviderConfig, SheetTable, WireTrace } from "../types.js";
import { hybridRankRows, pruneColumnsForQuery } from "./shared.js";

const SYSTEM_BLOCK_V2 = [
  "You are a precision data analyst working strictly over cloaked spreadsheet slices.",
  "Always keep synthetic identifiers, emails, phone numbers, and row citations like [R1] exact — never invent or alter IDs.",
  "Some numeric or date fields are generalised into bands or years as declared in the Schema Summary below; reason over them accordingly."
].join(" ");

export async function runVariant2(
  tables: SheetTable[],
  userQuery: string,
  provider: ProviderConfig,
  state: SwaparangState,
  opts?: { topK?: number }
): Promise<WireTrace> {
  const t0 = performance.now();
  const engine = new SwaparangEngine(state);
  const primary = tables[0] ?? { sheetName: "Sheet1", headers: [], rows: [] };
  // Hybrid semantic header classification enabled in Variant 2
  const cloaked = await engine.cloakTable(primary, { enableHybridSemantic: true });

  const { cloaked: cloakedQuery } = await encodeText(userQuery, state);
  const t1 = performance.now();

  const prunedColumns = pruneColumnsForQuery(cloakedQuery, cloaked.columns);
  const topK = opts?.topK ?? 6;

  // Hybrid retrieval over all columns: BM25 + dense embeddings (LM Studio, cached) or local TF-IDF
  const hybrid = await hybridRankRows(cloakedQuery, cloaked.cloakedRows, { topK, provider });
  const embeddingMode = hybrid.mode;
  const retrievedRowIndices = hybrid.ranked.map((c) => c.rowIndex);

  // Contextual Retrieval header: compact cloaked schema + generalisation legend
  const schemaSummary = cloaked.columns
    .filter((c) => prunedColumns.includes(c.name))
    .map((c) => `${c.name} (${c.concept}, ${c.handling})`)
    .join("; ");

  const contextLines = retrievedRowIndices.map((idx) => {
    const row = cloaked.cloakedRows[idx];
    const projected: Record<string, unknown> = {};
    for (const col of prunedColumns) projected[col] = row[col];
    return `[R${idx + 1}] ${JSON.stringify(projected)}`;
  });

  const cloakedDataBlock = [
    `Contextual Schema Summary (${primary.sheetName}, ${cloaked.cloakedRows.length} total rows, retrieval=${embeddingMode}):`,
    schemaSummary,
    "",
    "Retrieved Cloaked Slice:",
    ...contextLines,
    "",
    `User Question: ${cloakedQuery}`
  ].join("\n");

  const promptRes = encodePrompt(SYSTEM_BLOCK_V2, cloakedDataBlock, state);
  const t2 = performance.now();

  const answerKey = hmacKey(`v2-ans-${state.vault.epoch}`, `${provider.provider}:${provider.model}:${promptRes.promptHash}`);
  const cachedRestored = state.answerCache.get(answerKey, state.vault.epoch);

  let rawModelResponse = "";
  let outboundPayload: unknown = { cached: true, promptHash: promptRes.promptHash };
  let answerCacheHit = false;
  let tokenUsage: Record<string, unknown> | undefined;

  if (cachedRestored) {
    answerCacheHit = true;
    rawModelResponse = "[Served from Answer Cache — no outbound LLM call]";
  } else {
    const callRes = await callLlmProvider(provider, promptRes.systemPrompt, promptRes.userPrompt, {
      enableAnthropicPromptCache: true
    });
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
    // Hybrid vault decode handles LLM formatting drift (possessives, bolding, phone hyphens)
    const dec = decodeAnswer(rawModelResponse, state, { allowHybridFuzzy: true });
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
    variant: "v2",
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
        ? "Answer cache hit (Variant 2)"
        : `Contextual retrieval (${embeddingMode}) + hybrid vault decoder`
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
