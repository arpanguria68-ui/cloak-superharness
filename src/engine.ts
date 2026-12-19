// SPDX-License-Identifier: AGPL-3.0-only
import { SwaparangState, NAME_PART } from "./cache.js";
import { classifyColumns, ontology } from "./context.js";
import { encodePayload, encodeTexts, nameFirst, encodeValue, replayable } from "./encoder.js";
import { PLAIN_NUMBER, UNREAD } from "./column-totals.js";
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
  /** Rows from the top that are encoded in full and may be sent (all of them, unless `show` was given) */
  shownRows: number;
}

/** What of a big sheet can be sent at all: that many rows, or letters */
export interface SheetLimit {
  rows: number;
  chars: number;
}

const READ_ROWS = 5000; // running text is read this far at least, so that what one row shows to be private is hidden in the others
const TAIL_VALUES = 200; // of the rows after that, only the totals are sent: they list a column's most frequent values

/** shown: rows that may be sent. read: rows whose running text is encoded */
function rowLimits(table: SheetTable, show?: SheetLimit): { shown: number; read: number } {
  const all = table.rows.length;
  if (!show) return { shown: all, read: all };
  let chars = 0;
  let fits = 0;
  while (fits < all && fits < Math.max(show.rows, READ_ROWS) && chars <= show.chars * 1.5) {
    const row = table.rows[fits++];
    for (const h of table.headers) chars += String(row[h] ?? "").length + 1;
  }
  return { shown: Math.min(fits, show.rows), read: fits };
}

export interface BatchProgressInfo {
  chunkIndex: number;
  totalChunks: number;
  processedRows: number;
  totalRows: number;
  batchMs: number;
}

interface TailCell {
  outRow: Row;
  text: string;
  rawVal?: Row[string];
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
      /** only the first rows will be sent, the others only as column totals: their running text isn't encoded */
      show?: SheetLimit;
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
    // Names under "Customer" or "Paid To" are people even in a sheet of two rows, and so is a column full of names under any header. No other type: the engine
    // works out identifier types itself further on. A person's or the policy's rule wins.
    const byValue = Object.fromEntries(
      Object.entries(valueRules(table.headers, table.headers.map((h) => sample.map((r) => r[h])), columns)).filter(([, r]) => r.action === "keep" || r.concept === "PersonName")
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
    const { shown: shownRows, read: readRows } = rowLimits(table, opts?.show);
    const tail = new Map<string, TailCell[]>();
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
    // "Has diabetes" in the remarks of a row about a person is that person's
    const health = { person: columns.some((c) => c.action !== "ignore" && (c.concept === "CustomerId" || c.concept === "Email" || c.concept === "PersonName")) };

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
        health: { person: boolean };
        outRow: Row;
        column: string;
        rowIndex: number;
        text: string;
        identitySeed: string;
        /** Set for fail-closed scans of low-confidence columns: restored when the scan changes nothing */
        rawVal?: Row[string];
      }> = [];

      // a cell of a later row: scanTail replaces every one of them before anything is returned
      const addText = (job: (typeof freeTextJobs)[number]) => {
        if (job.rowIndex < readRows) return void freeTextJobs.push(job);
        const cells = tail.get(job.column) ?? [];
        tail.set(job.column, cells);
        cells.push({ outRow: job.outRow, text: job.text, rawVal: job.rawVal });
      };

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
              addText({ outRow, column: h, rowIndex, text: strVal, identitySeed, health });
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
            addText({ outRow, column: h, rowIndex, text: strVal, identitySeed, rawVal, health });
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
          addText({ outRow, column: h, rowIndex, text: strVal, identitySeed, health });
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
    for (const [column, cells] of tail) await this.scanTail(table, column, cells, cloakedRows.slice(0, readRows), health);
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
      chunkCount,
      shownRows
    };
  }

  /**
   * The running text of rows that are not sent. Only the totals use it, and they list a column's most
   * frequent values, or add up its numbers: those are encoded, each once. Any other cell becomes a mark that
   * says how many different values there are and how long they are, and nothing else.
   */
  private async scanTail(table: SheetTable, column: string, cells: TailCell[], read: Row[], health: { person: boolean }): Promise<void> {
    const key = (v: string) => v.trim().toLowerCase(); // two spellings of a name may get one stand-in: counted together
    const counts = new Map<string, number>();
    let filled = 0;
    let numbers = 0;
    for (const row of table.rows) {
      const v = row[column];
      const s = v === null || v === undefined ? "" : String(v).trim();
      if (!s) continue;
      filled++;
      if (PLAIN_NUMBER.test(s)) numbers++;
      counts.set(key(s), (counts.get(key(s)) ?? 0) + 1);
    }
    const wanted = numbers >= filled * 0.9 ? counts : new Set([...counts].sort((a, b) => b[1] - a[1]).slice(0, TAIL_VALUES).map(([v]) => v));
    // a value that the first rows hold too is encoded already
    const done = new Map(read.map((out, i) => [String(table.rows[i][column] ?? ""), String(out[column] ?? "")]));
    const texts = [...new Set(cells.filter((c) => !done.has(c.text) && wanted.has(key(c.text))).map((c) => c.text))];
    const encoded = await encodeTexts(texts.map((text) => ({ text, health })), this.state);
    texts.forEach((t, i) => done.set(t, encoded[i].cloaked));
    const marks = new Map<string, string>();
    for (const c of cells) {
      const cloaked = done.get(c.text);
      if (cloaked !== undefined) {
        c.outRow[column] = cloaked === c.text && c.rawVal !== undefined ? c.rawVal : cloaked;
        continue;
      }
      const own = c.text.trim();
      if (!marks.has(own)) marks.set(own, `${UNREAD}${marks.size}`.padEnd(Math.min(own.length, 100), UNREAD));
      c.outRow[column] = marks.get(own)!;
    }
  }
}
