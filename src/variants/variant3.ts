// SPDX-License-Identifier: AGPL-3.0-only
import { SwaparangState, hmacKey } from "../cache.js";
import { SwaparangEngine, SwaparangSheetResult } from "../engine.js";
import { ontology } from "../context.js";
import { decodeAnswer } from "../decoder.js";
import { encodePrompt, encodeText } from "../encoder.js";
import { callLlmProvider } from "../providers.js";
import { ProviderConfig, SheetTable, WireTrace } from "../types.js";
import { bm25RankRows, cosineSimilarity, extractVaultFakeEntities, hybridRankRows, pruneColumnsForQuery, vectorizeText } from "./shared.js";

const SYSTEM_BLOCK_V3 = [
  "You are an enterprise reasoning assistant operating on a cloaked multi-sheet entity graph and verified local rollups.",
  "Preserve all coordinate tags like [S1!R2] and all synthetic entity tokens verbatim.",
  "Use the Local Aggregations section directly for counting/grouping questions and the Graph Subgraph rows for entity-level questions."
].join(" ");

interface GraphRef {
  sheetIdx: number;
  sheetName: string;
  rowIndex: number;
}

export async function runVariant3(
  tables: SheetTable[],
  userQuery: string,
  provider: ProviderConfig,
  state: SwaparangState,
  opts?: { topK?: number }
): Promise<WireTrace> {
  const t0 = performance.now();
  const engine = new SwaparangEngine(state);
  const sheetResults: SwaparangSheetResult[] = [];
  for (const tbl of tables) {
    sheetResults.push(await engine.cloakTable(tbl, { enableHybridSemantic: true }));
  }

  const { cloaked: cloakedQuery } = await encodeText(userQuery, state);
  const t1 = performance.now();

  // Build local cloaked entity graph across all sheets using ontology join concepts
  const joinConcepts = new Set(["CustomerId", "Email", "PersonName", "CompanyName", "PAN", "GSTIN"]);
  const entityToRefs = new Map<string, GraphRef[]>();
  const rowKeys = new Map<string, string[]>();
  let edgeCount = 0;

  // Any column whose header appears in another sheet is a join key too ("BranchCode", "PolicyNo"),
  // whatever it was classified as. Cloaking is deterministic, so equal real values share a fake.
  const normHeader = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, "");
  const headerSheets = new Map<string, Set<number>>();
  sheetResults.forEach((res, sIdx) => {
    for (const c of res.columns) {
      const k = normHeader(c.name);
      if (!k) continue;
      const set = headerSheets.get(k) ?? new Set<number>();
      set.add(sIdx);
      headerSheets.set(k, set);
    }
  });
  const sharedHeader = (h: string) => (headerSheets.get(normHeader(h))?.size ?? 0) > 1;

  for (let sIdx = 0; sIdx < sheetResults.length; sIdx++) {
    const res = sheetResults[sIdx];
    const joinCols = res.columns.filter((c) => joinConcepts.has(c.concept) || sharedHeader(c.name));
    for (let rIdx = 0; rIdx < res.cloakedRows.length; rIdx++) {
      const row = res.cloakedRows[rIdx];
      for (const jc of joinCols) {
        const val = row[jc.name];
        if (!val || String(val).startsWith("[")) continue;
        const key = joinConcepts.has(jc.concept)
          ? `${jc.concept}:${String(val).trim().toLowerCase()}`
          : `col:${normHeader(jc.name)}:${String(val).trim().toLowerCase()}`;
        const list = entityToRefs.get(key) ?? [];
        list.push({ sheetIdx: sIdx, sheetName: res.sheetName, rowIndex: rIdx });
        entityToRefs.set(key, list);
        const keys = rowKeys.get(`${sIdx}:${rIdx}`) ?? [];
        keys.push(key);
        rowKeys.set(`${sIdx}:${rIdx}`, keys);
        edgeCount++;
      }
    }
  }

  // Extract synthetic entities in the cloaked query to pull 1-hop cross-sheet subgraph
  const queryEntities = extractVaultFakeEntities(cloakedQuery, state.vault);
  const matchedNodes: string[] = [];
  const graphHitSet = new Map<string, GraphRef>();

  for (const ent of queryEntities) {
    const entLower = ent.toLowerCase();
    for (const [nodeKey, refs] of entityToRefs.entries()) {
      if (nodeKey.endsWith(`:${entLower}`) || nodeKey.includes(entLower)) {
        matchedNodes.push(nodeKey);
        for (const r of refs) {
          graphHitSet.set(`${r.sheetIdx}:${r.rowIndex}`, r);
        }
      }
    }
  }
  // A named value in a column that is not a join key ("who owns phone X?") still points at its
  // row: match it against every cell
  const unmatched = new Set(queryEntities.map((e) => e.toLowerCase()).filter((e) => !matchedNodes.some((n) => n.includes(e))));
  if (unmatched.size > 0) {
    sheetResults.forEach((res, sIdx) =>
      res.cloakedRows.forEach((row, rIdx) => {
        for (const v of Object.values(row)) {
          const cell = String(v ?? "").trim().toLowerCase();
          if (!unmatched.has(cell)) continue;
          matchedNodes.push(`cell:${cell}`);
          graphHitSet.set(`${sIdx}:${rIdx}`, { sheetIdx: sIdx, sheetName: res.sheetName, rowIndex: rIdx });
        }
      })
    );
  }

  // No named entity matched: pick rows by the column values the question names, else rank them
  const primaryRes = sheetResults[0] ?? {
    sheetName: "Sheet1",
    columns: [],
    cloakedRows: [],
    reviewItems: []
  };
  const prunedColumns = pruneColumnsForQuery(cloakedQuery, primaryRes.columns);
  // Counts for every low-cardinality column of the primary sheet (status, segment, region, bands...),
  // computed over the CLOAKED rows, so they reveal nothing the rows themselves don't. Columns with
  // many distinct values (names, IDs) or mostly empty ones say nothing useful as counts.
  const nRows = primaryRes.cloakedRows.length;
  const candidates = primaryRes.columns
    .map((c) => {
      const counts: Record<string, number> = {};
      let filled = 0;
      for (const row of primaryRes.cloakedRows) {
        const v = row[c.name];
        if (v === null || v === undefined || String(v).trim() === "") continue;
        const key = String(v).trim();
        if (key.length > 40) continue;
        counts[key] = (counts[key] ?? 0) + 1;
        filled++;
      }
      return { name: c.name, counts, filled, distinct: Object.keys(counts).length };
    })
    // at most 20 values and clearly fewer values than rows (a near-unique column is an identifier)
    .filter((c) => nRows >= 4 && c.distinct >= 2 && c.distinct <= 20 && c.distinct <= c.filled * 0.8 && c.filled >= nRows * 0.6)
    .sort((a, b) => a.distinct - b.distinct)
    .slice(0, 10);

  // A question naming values of those columns ("Platinum customers", "high-risk with pending KYC")
  // asks for every row with those values, not the top few: AND across columns, OR within one
  const MAX_FILTERED = 25;
  const filterRefs: GraphRef[] = [];
  if (graphHitSet.size === 0) {
    const escape = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const said = candidates
      .map((c) => ({
        name: c.name,
        values: new Set(
          Object.keys(c.counts).filter(
            (v) => v.length >= 3 && new RegExp(`(?<![\\p{L}\\p{N}])${escape(v)}(?![\\p{L}\\p{N}])`, "iu").test(cloakedQuery)
          )
        )
      }))
      .filter((c) => c.values.size > 0);
    if (said.length > 0) {
      primaryRes.cloakedRows.forEach((row, rIdx) => {
        if (said.every((c) => c.values.has(String(row[c.name] ?? "").trim()))) {
          filterRefs.push({ sheetIdx: 0, sheetName: primaryRes.sheetName, rowIndex: rIdx });
        }
      });
      if (filterRefs.length > MAX_FILTERED) filterRefs.length = 0;
    }
  }
  if (graphHitSet.size === 0 && filterRefs.length === 0) {
    // No named entity: rank rows in EVERY sheet ("which transactions are on hold?" lives in the
    // second sheet); the second hop below then brings in the matching customers
    // The primary sheet keeps its own top-k (other sheets must not crowd it out); other sheets add
    // their best matching rows on top
    const k = opts?.topK ?? 5;
    const primaryHits = (await hybridRankRows(cloakedQuery, primaryRes.cloakedRows, { topK: k, provider })).ranked.map((h) => ({ ...h, sIdx: 0 }));
    const otherHits = sheetResults
      .slice(1)
      .flatMap((res, i) =>
        bm25RankRows(cloakedQuery, res.cloakedRows, res.columns.map((c) => c.name), k)
          .filter((h) => h.score > 0)
          .map((h) => ({ ...h, sIdx: i + 1 }))
      )
      .sort((a, b) => b.score - a.score)
      .slice(0, k);
    for (const h of [...primaryHits, ...otherHits]) {
      graphHitSet.set(`${h.sIdx}:${h.rowIndex}`, { sheetIdx: h.sIdx, sheetName: sheetResults[h.sIdx]?.sheetName ?? primaryRes.sheetName, rowIndex: h.rowIndex });
    }
  }

  // Second hop: rows in OTHER sheets sharing a join key with a hit row (customer -> their
  // transactions via CustomerId). The question names a person, the other sheet only carries the key.
  // Keys shared by many rows (a common company name) say nothing about this entity and are skipped.
  const filtered = new Set(filterRefs.map((r) => `${r.sheetIdx}:${r.rowIndex}`));
  const directRefs = [
    ...filterRefs,
    ...Array.from(graphHitSet.values()).filter((r) => !filtered.has(`${r.sheetIdx}:${r.rowIndex}`)).slice(0, opts?.topK ?? 8)
  ];
  const MAX_FANOUT = 50;
  const MAX_JOINED = 24;
  const joinedRefs: GraphRef[] = [];
  const seen = new Set(directRefs.map((r) => `${r.sheetIdx}:${r.rowIndex}`));
  for (const ref of directRefs) {
    for (const key of rowKeys.get(`${ref.sheetIdx}:${ref.rowIndex}`) ?? []) {
      const refs = entityToRefs.get(key) ?? [];
      if (refs.length > MAX_FANOUT) continue;
      for (const r of refs) {
        const k = `${r.sheetIdx}:${r.rowIndex}`;
        if (r.sheetIdx === ref.sheetIdx || seen.has(k) || joinedRefs.length >= MAX_JOINED) continue;
        seen.add(k);
        joinedRefs.push(r);
        matchedNodes.push(key);
      }
    }
  }
  const topRefs = [...directRefs, ...joinedRefs];
  const retrievedRowIndices = topRefs.map((r) => r.rowIndex);

  // Local cloaked aggregations for global analytical questions (zero raw PII exposed)
  const localAggregations: Record<string, unknown> = {
    totalSheets: sheetResults.length,
    totalRows: sheetResults.reduce((s, r) => s + r.cloakedRows.length, 0)
  };
  const countsBy: Record<string, Record<string, number>> = {};
  for (const c of candidates) countsBy[c.name] = c.counts;
  if (Object.keys(countsBy).length > 0) localAggregations.countsBy = countsBy;

  const contextLines = topRefs.map((ref) => {
    const sheet = sheetResults[ref.sheetIdx];
    const row = sheet.cloakedRows[ref.rowIndex];
    return `[S${ref.sheetIdx + 1}!R${ref.rowIndex + 1}] ${JSON.stringify(row)}`;
  });

  const cloakedDataBlock = [
    `Ontology Relationships Active: ${ontology.relationships.map((r) => `${r.from}->${r.relation}->${r.to}`).slice(0, 6).join(", ")}`,
    `Local Cloaked Aggregations: ${JSON.stringify(localAggregations)}`,
    "",
    "1-Hop Cloaked Subgraph Rows:",
    ...contextLines,
    "",
    `User Question: ${cloakedQuery}`
  ].join("\n");

  const promptRes = encodePrompt(SYSTEM_BLOCK_V3, cloakedDataBlock, state);
  const t2 = performance.now();

  // Entity-Gated Semantic Cache check:
  // Cosine similarity >= 0.85 over cloaked query vector AND 100% exact match on synthetic entity set!
  const qVec = vectorizeText(cloakedQuery);
  const entitySig = queryEntities.join("|");
  // A semantic hit may reuse an answer only if it was computed from the same rows, roll-ups and
  // model: a rephrased question over the same context is a hit, the same words over other data
  // (another upload, other rows retrieved) never are
  const contextFingerprint = hmacKey(
    `v3-ctx-${state.vault.epoch}`,
    `${provider.provider}:${provider.model}\n${JSON.stringify(localAggregations)}\n${contextLines.join("\n")}`
  );
  let semanticCacheHit = false;
  let cachedAnswer: string | undefined;
  let bestSim = 0;

  for (const entry of state.answerCache.entriesForEpoch(state.vault.epoch)) {
    const entrySig = (entry.entities ?? []).join("|");
    if (entrySig !== entitySig) continue; // Strict entity gate prevents cross-person contamination
    if (entry.fingerprint !== contextFingerprint) continue; // and the context gate prevents cross-data reuse
    if (entry.vector) {
      const sim = cosineSimilarity(qVec, entry.vector);
      if (sim > bestSim) bestSim = sim;
      if (sim >= 0.85) {
        semanticCacheHit = true;
        cachedAnswer = entry.value;
        break;
      }
    }
  }

  let rawModelResponse = "";
  let tokenUsage: Record<string, unknown> | undefined;
  let outboundPayload: unknown = {
    cached: true,
    entityGate: queryEntities,
    semanticSimilarity: Number(bestSim.toFixed(3))
  };

  if (!semanticCacheHit) {
    const callRes = await callLlmProvider(provider, promptRes.systemPrompt, promptRes.userPrompt, {
      enableAnthropicPromptCache: true
    });
    rawModelResponse = callRes.rawText;
    outboundPayload = callRes.outboundRequest;
    tokenUsage = callRes.usage;
  } else {
    rawModelResponse = `[Served from Entity-Gated Semantic Cache (sim=${bestSim.toFixed(2)}, entities=${entitySig || "none"}) — zero LLM call]`;
  }

  const t3 = performance.now();

  let restoredResponse: string;
  let residualWarnings: string[] = [];
  if (semanticCacheHit && cachedAnswer) {
    restoredResponse = cachedAnswer;
  } else {
    const dec = decodeAnswer(rawModelResponse, state, {
      allowHybridFuzzy: true,
      entities: queryEntities,
      vector: qVec
    });
    restoredResponse = dec.restored;
    residualWarnings = dec.residualWarnings;
    // Also index under semantic key for rephrased cloaked queries
    const semKey = hmacKey(`v3-sem-${state.vault.epoch}`, cloakedQuery);
    state.answerCache.set(semKey, state.vault.epoch, restoredResponse, {
      entities: queryEntities,
      vector: qVec,
      fingerprint: contextFingerprint
    });
  }
  const t4 = performance.now();

  const citations = [...restoredResponse.matchAll(/\[S(\d+)!R(\d+)\]/g)].map((m) => ({
    tag: m[0],
    rowIndex: Number(m[2]) - 1,
    sheet: sheetResults[Number(m[1]) - 1]?.sheetName ?? "Sheet1"
  }));

  return {
    variant: "v3",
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
      answerCacheHit: semanticCacheHit,
      cacheReason: semanticCacheHit
        ? `Entity-gated semantic cache hit (sim=${bestSim.toFixed(2)})`
        : "Graph subgraph + local rollup executed cleanly"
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
    reviewItems: sheetResults.flatMap((s) => s.reviewItems).slice(0, 100),
    columns: primaryRes.columns,
    entityGraphSummary: {
      nodeCount: entityToRefs.size,
      edgeCount,
      matchedNodes,
      localAggregations
    },
    tokenUsage
  };
}
