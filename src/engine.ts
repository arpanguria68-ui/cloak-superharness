// SPDX-License-Identifier: AGPL-3.0-only
import { SwaparangState, NAME_PART } from "./cache.js";
import { classifyColumns, ontology } from "./context.js";
import { encodePayload, encodeTexts, nameFirst, encodeValue, replayable } from "./encoder.js";
import { isPartyHeader, valueRules } from "./column-values.js";
import { effectiveHandling } from "./compliance.js";
import { isOpenLabel, labelType, noteOpenLabels } from "./open-labels.js";
import { inferIndianStatePrefix } from "./fakes.js";
import { generaliseValue } from "./identifiers.js";
import { columnKey } from "./text-util.js";
import { sampleRows, streamArrowChunks } from "./stream.js";
import { ColumnProfile, ColumnRule, EncodedPayload, ReviewItem, Row, SheetTable } from "./types.js";

/** Rewrite a classifier profile to reflect a column rule (what the column report shows) */
export function applyRuleToProfile(c: ColumnProfile, r: ColumnRule): void {
  c.method = r.source === "model" ? "local-model" : "user-rule";
  c.action = "auto";
  c.confidence = r.source === "model" ? Math.max(c.confidence, 0.8) : 1;
  if (r.action === "keep") c.handling = "passthrough";
  else if (r.action === "remove") c.handling = "suppress";
  else if (r.action === "generalise") c.handling = "generalise";
  else {
    const def = (r.concept && ontology.concepts[r.concept]) || undefined;
    const keepsOwn = c.concept !== "FreeText" && ontology.concepts[c.concept]?.handling !== "passthrough";
    c.concept = def ? r.concept! : keepsOwn ? c.concept : "QuasiIdentifier";
    const base = ontology.concepts[c.concept] ?? ontology.concepts.QuasiIdentifier;
    const h = effectiveHandling(c.concept, base.handling);
    c.handling = h === "passthrough" ? "replace" : h;
    c.tier = base.tier;
  }
}

export interface SwaparangSheetResult {
  sheetName: string;
  columns: ColumnProfile[];
  cloakedRows: Row[];
  payload: EncodedPayload;
  reviewItems: ReviewItem[];
  chunkCount: number;
}

export interface BatchProgressInfo {
  chunkIndex: number;
  totalChunks: number;
  processedRows: number;
  totalRows: number;
  batchMs: number;
}

export class SwaparangEngine {
  constructor(public state: SwaparangState) {}

  async cloakTable(
    table: SheetTable,
    opts?: {
      enableHybridSemantic?: boolean;
      chunkSize?: number;
      onBatchProgress?: (info: BatchProgressInfo) => void;
      /** per-column overrides by header (user > policy > local model > classifier) */
      columnRules?: Record<string, ColumnRule>;
    }
  ): Promise<SwaparangSheetResult> {
    // a table handed over as JSON hasn't been through the file parsers (formats.ts)
    if (table.headers.includes("__proto__")) {
      const headers = table.headers.map(columnKey);
      table = { ...table, headers, rows: table.rows.map((r) => Object.fromEntries(table.headers.map((h, i) => [headers[i], Object.hasOwn(r, h) ? r[h] : null]))) };
    }
    noteOpenLabels(this.state.vault, [table]);
    const sample = sampleRows(table.rows, 60);
    const columns = classifyColumns(table.headers, sample, {
      enableHybridSemantic: opts?.enableHybridSemantic ?? false
    });
    // plain numbers under a header nobody placed (counts, amounts) stay numbers, not PIN-code stand-ins.
    // Names under "Customer" or "Paid To" are people even in a sheet of two rows. No other type: the engine
    // works out identifier types itself further on. A person's or the policy's rule wins.
    const byValue = Object.fromEntries(
      Object.entries(valueRules(table.headers, table.headers.map((h) => sample.map((r) => r[h])), columns)).filter(([h, r]) => r.action === "keep" || (r.concept === "PersonName" && isPartyHeader(h)))
    );
    const rules = new Map(Object.entries({ ...byValue, ...(opts?.columnRules ?? {}) })); // a Map: a column may be called "constructor"
    for (const c of columns) {
      const r = rules.get(c.name);
      if (r) applyRuleToProfile(c, r);
    }
    const colByName = new Map(columns.map((c) => [c.name, c]));

    const cloakedRows: Row[] = [];
    const reviewItems: ReviewItem[] = [];
    let chunkCount = 0;
    const effectiveChunkSize = Math.max(1, opts?.chunkSize ?? 5000);
    const totalChunks = Math.max(1, Math.ceil(table.rows.length / effectiveChunkSize));

    // Identify coherence columns once
    const custIdCol = columns.find((c) => c.concept === "CustomerId")?.name;
    const emailCol = columns.find((c) => c.concept === "Email")?.name;
    const nameCol = columns.find((c) => c.concept === "PersonName")?.name;
    const panCol = columns.find((c) => c.concept === "PAN")?.name;
    const cityCol = columns.find((c) => c.concept === "City")?.name;
    const stateCol = columns.find((c) => c.concept === "State")?.name;
    const companyCol = columns.find((c) => c.concept === "CompanyName")?.name;

    // A fake for row 1 must not be the real value of row 7 (or of any other cloaked cell)
    const hidden = columns.filter((c) => c.handling !== "passthrough").map((c) => c.name);
    this.state.vault.reserveReals(
      (function* () {
        for (const row of table.rows) for (const h of hidden) if (typeof row[h] === "string") yield row[h] as string;
      })()
    );

    this.state.vault.beginBatch();
    try {
      const scanned = table.headers.filter((h) => {
        const p = colByName.get(h)!;
        const rule = rules.get(h);
        return rule ? rule.action === "cloak" && p.concept === "FreeText" : p.concept === "FreeText" || p.action === "ignore";
      });
      await nameFirst(
        (function* () {
          for (const row of table.rows) for (const h of scanned) if (typeof row[h] === "string" && !(row[h] as string).startsWith("=")) yield row[h] as string;
        })(),
        this.state
      );
      for await (const chunk of streamArrowChunks(table.headers, table.rows, effectiveChunkSize)) {
      const chunkT0 = performance.now();
      chunkCount++;
      const colAffects = new Map<string, number>();
      const freeTextJobs: Array<{
        outRow: Row;
        column: string;
        rowIndex: number;
        text: string;
        identitySeed: string;
        /** Set for fail-closed scans of low-confidence columns: restored when the scan changes nothing */
        rawVal?: Row[string];
      }> = [];

      for (let localIdx = 0; localIdx < chunk.rows.length; localIdx++) {
        const rowIndex = chunk.startRow + localIdx;
        const row = chunk.rows[localIdx];
        const outRow: Row = {};

        // Derive coherent row identity seed from CustomerId -> Email -> PersonName
        const idRaw =
          (custIdCol && row[custIdCol]) ||
          (emailCol && row[emailCol]) ||
          (nameCol && row[nameCol]) ||
          `row-${rowIndex}`;
        const identitySeed = String(idRaw).trim();

        const stateCode = inferIndianStatePrefix(
          String((stateCol && row[stateCol]) || (cityCol && row[cityCol]) || "")
        );

        // Pre-encode PAN and CompanyName if present so GSTIN / Email coherence works
        let fakePan: string | undefined;
        if (panCol && row[panCol]) {
          fakePan = encodeValue(row[panCol], "PAN", this.state, { identitySeed });
        }
        let fakeCompany: string | undefined;
        if (companyCol && row[companyCol]) {
          fakeCompany = encodeValue(row[companyCol], "CompanyName", this.state, { identitySeed });
          if (fakeCompany === String(row[companyCol]).trim()) fakeCompany = undefined; // "The buyer" names no company
        }

        // First pass: structured columns (so vault is pre-seeded before FreeText!)
        for (const h of table.headers) {
          const profile = colByName.get(h)!;
          const rawVal = row[h];
          if (rawVal === null || rawVal === undefined || String(rawVal).trim() === "") {
            outRow[h] = rawVal ?? null;
            continue;
          }

          const strVal = String(rawVal);

          // Excel formula trap: leave formula text intact, flag for review
          if (strVal.startsWith("=")) {
            outRow[h] = strVal;
            reviewItems.push({
              rowIndex,
              column: h,
              concept: profile.concept,
              reason: "Excel formula preserved — verify referenced cells and embedded literals",
              confidence: profile.confidence
            });
            continue;
          }

          const rule = rules.get(h);
          if (rule) {
            if (rule.action === "keep") outRow[h] = rawVal;
            else if (rule.action === "remove") outRow[h] = "[SUPPRESSED]";
            else if (rule.action === "generalise") outRow[h] = generaliseValue(rawVal) ?? encodeValue(rawVal, "QuasiIdentifier", this.state, { identitySeed });
            else if (profile.concept === "FreeText") {
              outRow[h] = strVal;
              freeTextJobs.push({ outRow, column: h, rowIndex, text: strVal, identitySeed });
              continue;
            } else outRow[h] = encodeValue(rawVal, profile.concept, this.state, { identitySeed, fakePan, fakeCompany, stateCode, handlingOverride: profile.handling });
            if (rule.action !== "keep") colAffects.set(h, (colAffects.get(h) ?? 0) + 1);
            continue;
          }

          if (profile.concept === "FreeText") continue; // Handled in second pass

          if (profile.action === "review") {
            reviewItems.push({
              rowIndex,
              column: h,
              concept: profile.concept,
              reason: `Medium confidence (${profile.confidence}) via ${profile.method}`,
              confidence: profile.confidence
            });
          }

          // Fail closed: a column the classifier can't place with confidence is NOT sent raw.
          // Every cell gets the free-text scan (vault replay + regex + names + openmasq);
          // cells with nothing sensitive keep their original value and type.
          // A label hidden only on a guess, which the request shows anyway, is scanned the same way.
          const guess = profile.method === "high-cardinality" && profile.concept === "QuasiIdentifier";
          if (profile.action === "ignore" || (guess && isOpenLabel(this.state.vault, strVal))) {
            outRow[h] = rawVal;
            freeTextJobs.push({ outRow, column: h, rowIndex, text: strVal, identitySeed, rawVal });
            continue;
          }

          const type = guess ? labelType(this.state.vault, strVal) : undefined;
          const encoded = encodeValue(rawVal, type ?? profile.concept, this.state, {
            guess,
            identitySeed,
            fakePan,
            fakeCompany,
            stateCode
          });
          outRow[h] = encoded;
          colAffects.set(h, (colAffects.get(h) ?? 0) + 1);
        }

        // Second pass: FreeText columns (using pre-seeded vault from pass 1!)
        for (const h of table.headers) {
          const profile = colByName.get(h)!;
          if (profile.concept !== "FreeText" || rules.has(h)) continue;
          const rawVal = row[h];
          if (rawVal === null || rawVal === undefined || String(rawVal).trim() === "") {
            outRow[h] = rawVal ?? null;
            continue;
          }
          const strVal = String(rawVal);
          if (strVal.startsWith("=")) {
            outRow[h] = strVal;
            continue;
          }
          // Cloaked once per chunk below, in one batched openmasq call
          outRow[h] = strVal;
          freeTextJobs.push({ outRow, column: h, rowIndex, text: strVal, identitySeed });
        }

        cloakedRows.push(outRow);
        if (localIdx > 0 && localIdx % 250 === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }

      // Second pass, batched: all FreeText cells of this chunk (vault already seeded by pass 1)
      if (freeTextJobs.length > 0) {
        const encoded = await encodeTexts(freeTextJobs, this.state);
        freeTextJobs.forEach((job, k) => {
          const { cloaked, matchCount } = encoded[k];
          const unchangedScan = job.rawVal !== undefined && cloaked === job.text;
          job.outRow[job.column] = unchangedScan ? job.rawVal : cloaked;
          if (matchCount > 0) {
            colAffects.set(job.column, (colAffects.get(job.column) ?? 0) + 1);
          } else if (/[A-Z][a-z]+\s+[A-Z][a-z]+/.test(job.text)) {
            reviewItems.push({
              rowIndex: job.rowIndex,
              column: job.column,
              concept: "FreeText",
              reason: "FreeText may contain unanchored proper names (rules-only v1 mode)",
              confidence: 0.5
            });
          }
        });
      }

      // Record aggregated chunk-level audit entries (never values)
      const now = new Date().toISOString();
      for (const [colName, count] of colAffects.entries()) {
        const p = colByName.get(colName)!;
        const def = ontology.concepts[p.concept] ?? ontology.concepts.FreeText;
        this.state.audit.record({
          timestamp: now,
          concept: p.concept,
          tier: def.tier,
          handling: def.handling,
          method: p.method,
          confidence: p.confidence,
          chunk: chunk.chunkIndex,
          rowsAffected: count,
          column: colName
        });
      }
      if (opts?.onBatchProgress) {
        opts.onBatchProgress({
          chunkIndex: chunk.chunkIndex,
          totalChunks,
          processedRows: cloakedRows.length,
          totalRows: table.rows.length,
          batchMs: Number((performance.now() - chunkT0).toFixed(2))
        });
      }
    }
    } finally {
      this.state.vault.endBatch();
    }

    // A pass-through cell must not equal a value that is hidden elsewhere: State "Delhi" in a row
    // whose City "Delhi" was replaced (or another row's city) would reveal it. Such cells get the same
    // fake. Runs after every row so a later row's hidden value is known; errs toward hiding.
    const passCols = columns.filter((c) => c.handling === "passthrough" && c.action !== "ignore").map((c) => c.name);
    if (passCols.length > 0) {
      const hiddenByReal = new Map<string, string>();
      for (const rec of this.state.vault.allRecords()) {
        if (rec.handling === "replace" && rec.concept !== NAME_PART && rec.real.length >= 3 && replayable(rec.real)) hiddenByReal.set(rec.real.trim().toLowerCase(), rec.fake);
      }
      for (const r of cloakedRows) {
        for (const h of passCols) {
          const v = r[h];
          if (typeof v !== "string") continue;
          const fake = hiddenByReal.get(v.trim().toLowerCase());
          if (fake) r[h] = fake;
        }
      }
    }

    const payload = encodePayload(cloakedRows, columns, this.state, table.rows);
    return {
      sheetName: table.sheetName,
      columns,
      cloakedRows,
      payload,
      reviewItems: reviewItems.slice(0, 100),
      chunkCount
    };
  }
}
