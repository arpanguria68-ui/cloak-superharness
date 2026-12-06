// SPDX-License-Identifier: AGPL-3.0-only
import { callLmStudioEmbeddings } from "../providers.js";
import { Vault } from "../cache.js";
import { ColumnProfile, ProviderConfig, Row } from "../types.js";

// Function words carry no retrieval signal ("who", "the", "their"); kept out of BM25 query terms
const STOPWORDS = new Set("a an the and or but of to in on at by for with from as is are was were be been being am do does did has have had who whom whose what which when where why how this that these those it its their them they there here we our you your he she his her i me my not no yes any all some many much more most such than then so if into out up down over under again also just only very can could should would will shall may might must about after before during while each every both few other same own per via vs".split(" "));

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9@._+-]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

export function rowToSearchString(row: Row, columns?: string[]): string {
  const keys = columns ?? Object.keys(row);
  return keys
    .map((k) => `${k}: ${row[k] ?? ""}`)
    .join(" | ");
}

/**
 * Local BM25 retrieval over already-cloaked rows.
 */
export function bm25RankRows(
  cloakedQuery: string,
  cloakedRows: Row[],
  columns: string[],
  topK = 8
): Array<{ rowIndex: number; score: number }> {
  if (cloakedRows.length === 0) return [];
  const qTokens = tokenize(cloakedQuery).filter((t) => !STOPWORDS.has(t));
  if (qTokens.length === 0) {
    return cloakedRows.slice(0, topK).map((_, idx) => ({ rowIndex: idx, score: 1 }));
  }

  const docs = cloakedRows.map((r) => tokenize(rowToSearchString(r, columns)));
  const avgDl = docs.reduce((s, d) => s + d.length, 0) / Math.max(1, docs.length);
  const N = docs.length;

  const df = new Map<string, number>();
  for (const doc of docs) {
    const uniq = new Set(doc);
    for (const t of uniq) df.set(t, (df.get(t) ?? 0) + 1);
  }

  const k1 = 1.5;
  const b = 0.75;
  const scored = docs.map((doc, rowIndex) => {
    const tf = new Map<string, number>();
    for (const t of doc) tf.set(t, (tf.get(t) ?? 0) + 1);

    let score = 0;
    for (const qt of qTokens) {
      const f = tf.get(qt) ?? 0;
      if (f === 0) continue;
      const docFreq = df.get(qt) ?? 0;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      const denom = f + k1 * (1 - b + b * (doc.length / Math.max(1, avgDl)));
      score += idf * ((f * (k1 + 1)) / denom);
    }

    // Exact substring boost for synthetic IDs, emails, phones, names in query
    const rawDoc = rowToSearchString(cloakedRows[rowIndex], columns).toLowerCase();
    for (const qt of qTokens) {
      if (qt.length >= 4 && rawDoc.includes(qt)) score += 1.25;
    }

    return { rowIndex, score };
  });

  scored.sort((a, b2) => b2.score - a.score);
  const nonZero = scored.filter((s) => s.score > 0);
  if (nonZero.length > 0) return nonZero.slice(0, topK);
  return scored.slice(0, Math.min(topK, cloakedRows.length));
}

/**
 * Prune columns relevant to the query while preserving join keys and key entity columns.
 */
export function pruneColumnsForQuery(
  query: string,
  profiles: ColumnProfile[]
): string[] {
  const qLower = query.toLowerCase();
  const qTokens = tokenize(query).filter((t) => t.length >= 3);
  const alwaysKeep = new Set(["CustomerId", "PersonName", "Email", "CompanyName"]);
  const picked: string[] = [];

  for (const p of profiles) {
    if (alwaysKeep.has(p.concept)) {
      picked.push(p.name);
      continue;
    }
    const normCol = p.name.toLowerCase();
    const normConcept = p.concept.toLowerCase();
    if (
      qLower.includes(normCol) ||
      qLower.includes(normConcept) ||
      qTokens.some((qt) => normCol.includes(qt) || normConcept.includes(qt))
    ) {
      picked.push(p.name);
      continue;
    }
    if (
      (qLower.includes("contact") || qLower.includes("reach") || qLower.includes("call")) &&
      (p.concept === "Phone" || p.concept === "Email" || p.concept === "StreetAddress")
    ) {
      picked.push(p.name);
      continue;
    }
    if (
      (qLower.includes("tax") || qLower.includes("bank") || qLower.includes("pay") || qLower.includes("salary") || qLower.includes("income") || qLower.includes("risk") || qLower.includes("fraud")) &&
      (p.concept === "PAN" || p.concept === "GSTIN" || p.concept === "Salary" || p.concept === "BankAccount" || p.concept === "IFSC" || p.concept === "FreeText")
    ) {
      picked.push(p.name);
      continue;
    }
  }

  // Descriptive text columns (notes, descriptions, remarks) carry the context most questions are
  // about, whatever their header is called: keep them so the model can actually see the answer
  for (const p of profiles) {
    if (picked.includes(p.name) || p.concept !== "FreeText") continue;
    const samples = p.sampleValues ?? [];
    const avgLen = samples.length ? samples.reduce((s, v) => s + String(v).length, 0) / samples.length : 0;
    if (avgLen >= 20 && samples.some((v) => /\s/.test(String(v)))) picked.push(p.name);
  }

  // If pruning was too aggressive or query is broad, return all columns (capped at 18 for wide real tables)
  if (picked.length <= 2 || qLower.includes("all") || qLower.includes("summar")) {
    if (profiles.length <= 18 || qLower.includes("all column")) {
      return profiles.map((p) => p.name);
    }
    const merged = new Set(picked);
    for (const p of profiles) {
      if (merged.size >= 18) break;
      merged.add(p.name);
    }
    return Array.from(merged);
  }
  return picked;
}

export function vectorizeText(text: string): Map<string, number> {
  const vec = new Map<string, number>();
  const tokens = tokenize(text);
  for (const t of tokens) {
    vec.set(`w:${t}`, (vec.get(`w:${t}`) ?? 0) + 1);
  }
  const clean = ` ${text.toLowerCase().replace(/\s+/g, " ")} `;
  for (let i = 0; i <= clean.length - 3; i++) {
    const tri = clean.slice(i, i + 3);
    vec.set(`g:${tri}`, (vec.get(`g:${tri}`) ?? 0) + 0.5);
  }
  return vec;
}

export function cosineSimilarity(a: Map<string, number>, b: Map<string, number>): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (const v of a.values()) na += v * v;
  for (const v of b.values()) nb += v * v;
  if (na === 0 || nb === 0) return 0;
  for (const [k, v] of a.entries()) {
    const bv = b.get(k);
    if (bv) dot += v * bv;
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export function cosineNumberArrays(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * Extract all synthetic vault tokens present in a cloaked prompt for entity-gated semantic caching.
 */
export function extractVaultFakeEntities(cloakedText: string, vault: Vault): string[] {
  const lower = cloakedText.toLowerCase();
  const matched: string[] = [];
  for (const rec of vault.allFakesLongestFirst()) {
    if (rec.fake.length >= 3 && !rec.fake.startsWith("[") && lower.includes(rec.fake.toLowerCase())) {
      matched.push(rec.fake);
    }
  }
  return Array.from(new Set(matched)).sort();
}

/**
 * Hybrid ranking over ALL columns of already-cloaked rows: BM25 (exact words, IDs) plus dense
 * similarity (paraphrases: "money back" vs "refund"). Dense vectors come from the local LM Studio
 * embedding model when the provider is LM Studio (cloaked text only; cached per text), else from
 * local TF-IDF n-grams. Small tables are scored in full; large ones re-rank the top BM25 candidates.
 */
export async function hybridRankRows(
  query: string,
  rows: Row[],
  opts: { topK: number; provider?: ProviderConfig }
): Promise<{ ranked: Array<{ rowIndex: number; score: number }>; mode: string }> {
  if (rows.length === 0) return { ranked: [], mode: "none" };
  const columns = Object.keys(rows[0]);
  const texts = rows.map((r) => rowToSearchString(r, columns));
  // Dense similarity works on prose: embed the descriptive columns (4+ words on average: notes,
  // descriptions, remarks), not IDs, emails and fake names that blur every score together
  const words = (v: unknown) => (typeof v === "string" ? v.trim().split(/s+/).length : 0);
  const sample = rows.slice(0, 200);
  const prose = columns.filter((c) => sample.reduce((n, r) => n + words(r[c]), 0) / Math.max(1, sample.length) >= 4);
  const semTexts = prose.length > 0 ? rows.map((r) => prose.map((c) => String(r[c] ?? "")).join(" . ")) : texts;
  const lexical = new Map(bm25RankRows(query, rows, columns, rows.length).map((r) => [r.rowIndex, r.score]));
  const maxLex = Math.max(1e-6, ...lexical.values());
  const byLex = rows.map((_, i) => i).sort((a, b) => (lexical.get(b) ?? 0) - (lexical.get(a) ?? 0));
  const candidates = rows.length <= 400 ? byLex : byLex.slice(0, 300);

  const dense = new Map<number, number>();
  let mode = "bm25+tfidf";
  const p = opts.provider;
  if (p && (p.provider === "lmstudio" || p.embeddingModel)) {
    const embeds = await callLmStudioEmbeddings([query, ...candidates.map((i) => semTexts[i])], {
      baseUrl: p.embeddingBaseUrl || p.baseUrl,
      model: p.embeddingModel,
      apiKey: p.apiKey
    });
    if (embeds && embeds.length === candidates.length + 1) {
      mode = `bm25+lmstudio:${p.embeddingModel || "default"}`;
      candidates.forEach((idx, k) => dense.set(idx, Math.max(0, cosineNumberArrays(embeds[0], embeds[k + 1]))));
    }
  }
  if (dense.size === 0) {
    const qVec = vectorizeText(query);
    for (const idx of candidates) dense.set(idx, cosineSimilarity(qVec, vectorizeText(semTexts[idx])));
  }
  // Cosines bunch together (0.6-0.8); spread them so the best semantic match can outrank a stray keyword
  const dv = [...dense.values()];
  const dMin = Math.min(...dv);
  const dMax = Math.max(...dv);
  if (dMax - dMin > 1e-6) for (const [k, v] of dense) dense.set(k, (v - dMin) / (dMax - dMin));
  const ranked = candidates
    .map((idx) => ({ rowIndex: idx, score: 0.5 * ((lexical.get(idx) ?? 0) / maxLex) + 0.5 * (dense.get(idx) ?? 0) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, opts.topK);
  return { ranked, mode };
}
