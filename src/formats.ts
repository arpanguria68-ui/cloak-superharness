// SPDX-License-Identifier: AGPL-3.0-only
import { isWord, readWord } from "./word.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import { Readable } from "node:stream";
import { excelSerialToIso, isLikelyExcelSerialDate } from "./regex.js";
import { CellValue, Row, SheetTable } from "./types.js";
import { columnKey, parenGroups, stripXmlComments } from "./text-util.js";

/**
 * Normalize raw parsed cells using Excel-compatible rules:
 * - Numeric serial dates (when header suggests date/dob) -> ISO YYYY-MM-DD
 * - Empty strings -> null
 */
export function normalizeTableCells(table: SheetTable): SheetTable {
  const dateHeaderRe = /(date|dob|birth|created|updated|joined|signup)/i;
  const nonDateSuffixRe = /(?:^|[\s_-])(id|by|count|code|format|type|flag|num|seq)$/i;
  const isDateHeader = (h: string) => {
    const spaced = h.replace(/([a-z])([A-Z])/g, "$1 $2").trim();
    return dateHeaderRe.test(spaced) && !nonDateSuffixRe.test(spaced);
  };
  const normalizedRows: Row[] = table.rows.map((row) => {
    const out: Row = {};
    for (const h of table.headers) {
      let val = row[h];
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (trimmed === "") {
          val = null;
        } else if (isDateHeader(h) && /^\d{5}(\.\d+)?$/.test(trimmed)) {
          const num = Number(trimmed);
          val = isLikelyExcelSerialDate(num) ? (excelSerialToIso(num) ?? trimmed) : trimmed;
        } else {
          val = trimmed;
        }
      } else if (typeof val === "number" && isDateHeader(h) && isLikelyExcelSerialDate(val)) {
        val = excelSerialToIso(val) ?? val;
      }
      out[h] = val;
    }
    return out;
  });
  return { sheetName: table.sheetName, headers: table.headers, rows: normalizedRows };
}

/**
 * Parse CSV, TSV, semicolon-separated, or pipe-separated text handling RFC-4180 quotes and CRLF/LF.
 */
export function parseDelimitedText(text: string, sheetName = "Sheet1", delimiter?: "," | "\t" | ";" | "|"): SheetTable {
  const clean = text.replace(/^\uFEFF/, "");
  const firstLine = clean.split(/\r?\n/, 1)[0] ?? "";
  let sep: "," | "\t" | ";" | "|" = delimiter ?? ",";
  if (!delimiter) {
    const counts: Array<["," | "\t" | ";" | "|", number]> = [
      ["\t", (firstLine.match(/\t/g) ?? []).length],
      [",", (firstLine.match(/,/g) ?? []).length],
      [";", (firstLine.match(/;/g) ?? []).length],
      ["|", (firstLine.match(/\|/g) ?? []).length]
    ];
    counts.sort((a, b) => b[1] - a[1]);
    if (counts[0][1] > 0) sep = counts[0][0];
  }

  const rowsRaw: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === sep) {
        row.push(field);
        field = "";
      } else if (ch === "\r") {
        if (clean[i + 1] === "\n") i++;
        row.push(field);
        rowsRaw.push(row);
        row = [];
        field = "";
      } else if (ch === "\n") {
        row.push(field);
        rowsRaw.push(row);
        row = [];
        field = "";
      } else {
        field += ch;
      }
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rowsRaw.push(row);
  }

  const nonEmpty = rowsRaw.filter((r) => r.some((c) => c.trim() !== ""));
  if (nonEmpty.length === 0) {
    return { sheetName, headers: [], rows: [] };
  }

  const headers = nonEmpty[0].map((h, idx) => columnKey(h.trim()) || `Column_${idx + 1}`);
  const rows: Row[] = nonEmpty.slice(1).map((r) => {
    const obj: Row = {};
    for (let i = 0; i < headers.length; i++) {
      const val = (r[i] ?? "").trim();
      obj[headers[i]] = val === "" ? null : val;
    }
    return obj;
  });

  return normalizeTableCells({ sheetName, headers, rows });
}

export function serializeToCsv(headers: string[], rows: Row[]): string {
  const escape = (v: CellValue): string => {
    if (v === null || v === undefined) return "";
    const s = String(v);
    if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };
  const lines = [headers.map(escape).join(",")];
  for (const r of rows) {
    lines.push(headers.map((h) => escape(r[h])).join(","));
  }
  return lines.join("\n");
}

function flattenObject(obj: Record<string, unknown>, prefix = ""): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : columnKey(k);
    if (v === null || v === undefined) {
      out[key] = null;
    } else if (Array.isArray(v)) {
      out[key] = v.map((item) => (typeof item === "object" && item !== null ? JSON.stringify(item) : String(item))).join("; ");
    } else if (typeof v === "object") {
      Object.assign(out, flattenObject(v as Record<string, unknown>, key));
    } else {
      out[key] = v as CellValue;
    }
  }
  return out;
}

/**
 * Parse JSON arrays, nested `{ rows/data/records }` objects, or NDJSON/JSONL into canonical SheetTable.
 */
export function parseJsonData(text: string, sheetName = "JsonTable"): SheetTable {
  const trimmed = text.trim();
  if (!trimmed) return { sheetName, headers: [], rows: [] };

  let records: unknown[] = [];
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) records = parsed;
  } else if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const arrCandidate =
        parsed.rows ??
        parsed.data ??
        parsed.records ??
        parsed.items ??
        Object.values(parsed).find((v) => Array.isArray(v) && v.length > 0 && typeof v[0] === "object" && v[0] !== null);
      if (Array.isArray(arrCandidate)) {
        records = arrCandidate;
      } else {
        records = [parsed];
      }
    } catch {
      // Fall back to JSONL / NDJSON
      records = trimmed
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    }
  } else {
    records = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  }

  const flattened = records.map((r) =>
    typeof r === "object" && r !== null ? flattenObject(r as Record<string, unknown>) : { Value: String(r) }
  );
  const headerSet = new Set<string>();
  for (const r of flattened) {
    for (const k of Object.keys(r)) headerSet.add(k);
  }
  const headers = Array.from(headerSet);
  const rows = flattened.map((r) => {
    const row: Row = {};
    for (const h of headers) row[h] = r[h] ?? null;
    return row;
  });

  return normalizeTableCells({ sheetName, headers, rows });
}

/**
 * Parse simple XML record collections (`<rows><row><Col>Val</Col></row></rows>`) into SheetTable.
 */
export function parseXmlData(text: string, sheetName = "XmlTable"): SheetTable {
  const clean = stripXmlComments(text.replace(/<\?xml[^?]{0,2000}\?>/gi, "")).trim();
  const rootMatch = clean.match(/^<([A-Za-z0-9_:-]+)[^>]*>([\s\S]*)<\/\1>$/);
  const inner = rootMatch ? rootMatch[2] : clean;

  const rowBlocks = [...inner.matchAll(/<([A-Za-z0-9_:-]+)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g)];
  const rows: Row[] = [];
  const headerSet = new Set<string>();

  for (const block of rowBlocks) {
    const body = block[2];
    const fields = [...body.matchAll(/<([A-Za-z0-9_:-]+)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g)];
    if (fields.length === 0) continue;
    const row: Row = {};
    for (const f of fields) {
      const col = columnKey(f[1]);
      const val = f[2].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim();
      headerSet.add(col);
      row[col] = val === "" ? null : val;
    }
    rows.push(row);
  }

  const headers = Array.from(headerSet);
  return normalizeTableCells({
    sheetName,
    headers,
    rows: rows.map((r) => {
      const out: Row = {};
      for (const h of headers) out[h] = r[h] ?? null;
      return out;
    })
  });
}

/**
 * Parse SQL INSERT statements (`INSERT INTO tbl (col1, col2) VALUES (...), (...);`) into SheetTable.
 */
export function parseSqlInsertDump(text: string, sheetName = "SqlTable"): SheetTable {
  // Bounded column list, and only up to the last ";": otherwise every unfinished INSERT rescans the rest of the text
  const insertRe = /INSERT\s+INTO\s+[`"\[]?([A-Za-z0-9_.]{1,200})[`"\]]?\s*\(([^();]{1,10000})\)\s*VALUES\s*([\s\S]*?);/gi;
  const rows: Row[] = [];
  let headers: string[] = [];
  let tableName = sheetName;

  let m: RegExpExecArray | null;
  const statements = text.slice(0, text.lastIndexOf(";") + 1);
  while ((m = insertRe.exec(statements)) !== null) {
    tableName = m[1] || sheetName;
    const cols = m[2].split(",").map((c) => columnKey(c.trim().replace(/^[`"\[]|[`"\]]$/g, "")));
    if (headers.length === 0) headers = cols;

    const valuesPart = m[3].trim();
    for (const group of parenGroups(valuesPart)) {
      const t = [group, group];
      const rawVals = parseDelimitedText(t[1], "tmp", ",");
      // parseDelimitedText treats first line as header, so construct via single-line parse
      const parsedTuple = parseDelimitedText(`${cols.join(",")}\n${t[1].replace(/'/g, '"')}`, "tmp", ",");
      if (parsedTuple.rows[0]) {
        const row: Row = {};
        for (let i = 0; i < cols.length; i++) {
          const val = parsedTuple.rows[0][cols[i]];
          row[cols[i]] = val === "NULL" || val === "null" ? null : val;
        }
        rows.push(row);
      } else {
        void rawVals;
      }
    }
  }

  return normalizeTableCells({ sheetName: tableName, headers, rows });
}

/**
 * Parse unstructured plain text lines/paragraphs into a FreeText table so the same pipeline handles docs & logs.
 */
export function parsePlainTextData(text: string, sheetName = "TextNotes"): SheetTable {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const rows: Row[] = lines.map((line, i) => ({
    LineNo: i + 1,
    Notes: line
  }));
  return { sheetName, headers: ["LineNo", "Notes"], rows };
}

/**
 * Unified format router matching Excel's canonical SheetTable[] shape across XLSX, CSV/TSV, JSON, XML, SQL, and TXT.
 */
export async function ingestAnyInput(
  input: string | Buffer,
  filename = "data.csv"
): Promise<SheetTable[]> {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".xlsx") || lower.endsWith(".xlsm")) {
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(input, "utf8");
    return parseXlsxBuffer(buf);
  }

  if (isWord(lower)) {
    const read = readWord(Buffer.isBuffer(input) ? input : Buffer.from(input, "utf8"));
    return [parsePlainTextData(read.text, filename.replace(/\.[^.]+$/, "") || "Document")];
  }

  const text = Buffer.isBuffer(input) ? input.toString("utf8") : input;
  const trimmed = text.trim();
  // Prose files: one line per row, before any content sniffing. Read as CSV, every line lost what came
  // after its first comma; a Markdown file opening with "[link](...)" or "<div>" isn't JSON or XML either
  if (/\.(txt|md|markdown|log)$/.test(lower)) {
    return [parsePlainTextData(text, filename.replace(/\.[^.]+$/, "") || "TextData")];
  }

  if (lower.endsWith(".json") || lower.endsWith(".jsonl") || lower.endsWith(".ndjson") || (!lower.endsWith(".csv") && !lower.endsWith(".tsv") && (trimmed.startsWith("[") || trimmed.startsWith("{")))) {
    return [parseJsonData(text, filename.replace(/\.[^.]+$/, "") || "JsonData")];
  }
  if (lower.endsWith(".xml") || (!lower.endsWith(".csv") && trimmed.startsWith("<") && trimmed.includes("</"))) {
    return [parseXmlData(text, filename.replace(/\.[^.]+$/, "") || "XmlData")];
  }
  if (lower.endsWith(".sql") || /\bINSERT\s+INTO\b/i.test(trimmed)) {
    const parsed = parseSqlInsertDump(text);
    if (parsed.rows.length > 0) return [parsed];
  }
  if (lower.endsWith(".tsv")) {
    return [parseDelimitedText(text, filename.replace(/\.[^.]+$/, "") || "Sheet1", "\t")];
  }
  if (!trimmed.includes(",") && !trimmed.includes("\t") && !trimmed.includes(";")) {
    return [parsePlainTextData(text, filename.replace(/\.[^.]+$/, "") || "TextData")];
  }
  return [parseDelimitedText(text, filename.replace(/\.[^.]+$/, "") || "Sheet1")];
}

function normalizeExcelCell(val: ExcelJS.CellValue): CellValue {
  if (val === null || val === undefined) return null;
  if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") return val;
  // a time without a date is kept as a moment on Excel's day zero
  if (val instanceof Date) return val.getTime() < Date.UTC(1900, 0, 1) ? val.toISOString().slice(11, 19) : val.toISOString().slice(0, 10);
  if (typeof val === "object") {
    if ("formula" in val && val.formula) {
      // the value Excel worked out, when the file has one; the formula itself only when it doesn't
      const result = (val as { result?: ExcelJS.CellValue }).result;
      if (result !== undefined && result !== null && !(typeof result === "object" && "error" in (result as object))) return normalizeExcelCell(result);
      return `=${val.formula}`;
    }
    if ("richText" in val && Array.isArray(val.richText)) {
      return val.richText.map((r) => r.text).join("");
    }
    if ("text" in val && typeof val.text === "string") return val.text;
    if ("result" in val) return normalizeExcelCell(val.result as ExcelJS.CellValue);
  }
  return String(val);
}

function extractHeaderAndRows(sheetName: string, rawRows: CellValue[][]): SheetTable {
  if (rawRows.length === 0) return { sheetName, headers: [], rows: [] };

  let headerRowIdx = 0;
  const scanLimit = Math.min(10, rawRows.length);
  let maxCols = 0;
  for (let r = 0; r < scanLimit; r++) {
    maxCols = Math.max(maxCols, rawRows[r].length);
  }
  for (let r = 0; r < scanLimit; r++) {
    let nonEmpty = 0;
    for (const v of rawRows[r]) {
      if (v !== null && v !== undefined && String(v).trim() !== "") nonEmpty++;
    }
    if (nonEmpty >= 2) {
      headerRowIdx = r;
      break;
    }
  }

  const headerArr = rawRows[headerRowIdx] ?? [];
  const effectiveColCount = Math.max(maxCols, headerArr.length);
  const headers: string[] = [];
  const seenHeaders = new Map<string, number>();
  for (let c = 0; c < effectiveColCount; c++) {
    const v = headerArr[c];
    const base = v !== null && v !== undefined && String(v).trim() ? columnKey(String(v).trim()) : `Column_${c + 1}`;
    const count = (seenHeaders.get(base) ?? 0) + 1;
    seenHeaders.set(base, count);
    headers.push(count === 1 ? base : `${base}_${count}`);
  }

  const rows: Row[] = [];
  for (let r = headerRowIdx + 1; r < rawRows.length; r++) {
    const arr = rawRows[r];
    const obj: Row = {};
    let hasData = false;
    for (let c = 0; c < headers.length; c++) {
      const val = c < arr.length ? arr[c] : null;
      if (val !== null && val !== undefined && String(val).trim() !== "") hasData = true;
      obj[headers[c]] = val ?? null;
    }
    if (hasData) rows.push(obj);
  }

  return normalizeTableCells({ sheetName, headers, rows });
}

let streaming = 0;

/**
 * ExcelJS's streaming reader writes each sheet, as it is, to a temporary file, and leaves the file behind
 * when the workbook turns out to be damaged. Removed a little after the last reader stops: a reader that
 * failed may still be opening its file, and ExcelJS doesn't catch the error if that file is gone.
 */
function sweepExcelTemp() {
  if (streaming > 0) return; // the one now running sweeps when it ends
  const ours = `tmp-${process.pid}-`; // the name the "tmp" package gives; only ExcelJS uses it here
  for (const name of fs.readdirSync(os.tmpdir())) if (name.startsWith(ours)) fs.rmSync(path.join(os.tmpdir(), name), { force: true });
}

export async function parseXlsxStreaming(buffer: Buffer): Promise<SheetTable[]> {
  streaming++;
  try {
    return await readXlsxStream(buffer);
  } finally {
    if (--streaming === 0) {
      setTimeout(() => {
        try {
          sweepExcelTemp();
        } catch (err) {
          console.warn(`[swaparang] Could not remove temporary Excel files: ${(err as Error).message}`);
        }
      }, 3000).unref();
    }
  }
}

/**
 * In a damaged workbook the zip reader fails while ExcelJS waits for the rest of a sheet, which never
 * comes: it would wait for ever. So the zip reader's own error ends the reading.
 */
async function readXlsxStream(buffer: Buffer): Promise<SheetTable[]> {
  if (!buffer.length) throw new Error("The workbook is empty.");
  const input = Readable.from(buffer);
  const damaged = new Promise<never>((_, reject) => {
    const pipe = input.pipe.bind(input);
    input.pipe = ((zip: NodeJS.WritableStream, opts?: { end?: boolean }) => {
      zip.once("error", reject);
      return pipe(zip, opts);
    }) as typeof input.pipe;
  });
  return Promise.race([readSheets(input), damaged]);
}

async function readSheets(input: Readable): Promise<SheetTable[]> {
  const reader = new ExcelJS.stream.xlsx.WorkbookReader(input, {
    worksheets: "emit",
    sharedStrings: "cache",
    styles: "ignore",
    hyperlinks: "ignore"
  });
  const tables: SheetTable[] = [];
  for await (const ws of reader) {
    const sheetName = (ws as unknown as { name?: string }).name || `Sheet${tables.length + 1}`;
    const rawRows: CellValue[][] = [];
    for await (const row of ws) {
      const vals = Array.isArray(row.values) ? row.values.slice(1) : [];
      rawRows.push(vals.map((v) => normalizeExcelCell(v as ExcelJS.CellValue)));
    }
    if (rawRows.length > 0) {
      tables.push(extractHeaderAndRows(sheetName, rawRows));
    }
  }
  return tables;
}

/** The file itself can't be opened. The message is for the person who sent it */
export class WorkbookError extends Error {
  constructor(cause: unknown) {
    super("This workbook can't be opened: it is damaged, incomplete or protected with a password. Open it in Excel, save it again without a password and attach the new copy.", { cause });
    this.name = "WorkbookError";
  }
}

export async function parseXlsxBuffer(buffer: Buffer): Promise<SheetTable[]> {
  // Use streaming WorkbookReader for large Excel workbooks (> 4 MB) to keep memory low
  if (buffer.length > 4 * 1024 * 1024) {
    try {
      const streamed = await parseXlsxStreaming(buffer);
      if (streamed.length > 0) return streamed;
    } catch {
      // Fall back to standard workbook loader
    }
  }

  const wb = new ExcelJS.Workbook();
  // Charts and pictures are not read, and exceljs fails on the whole file when another program drew them
  // (openpyxl, LibreOffice): leave them out
  const skip = async () => undefined;
  Object.assign(wb.xlsx, { _processDrawingEntry: skip, _processDrawingRelsEntry: skip });
  await wb.xlsx.load(buffer as unknown as ArrayBuffer, { ignoreNodes: ["drawing", "legacyDrawing", "picture"] } as never).catch((e: unknown) => {
    throw new WorkbookError(e);
  });
  const tables: SheetTable[] = [];

  for (const ws of wb.worksheets) {
    if (ws.rowCount === 0) continue;
    const colCount = Math.max(ws.columnCount, ws.getRow(1).cellCount);
    if (colCount === 0) continue;

    // Detect header row in first 10 rows (skip leading blank or single-cell title banner rows).
    // A merged cell repeats its value in every cell it covers: a title merged across the row counts once.
    const filledCells = (r: number): { count: number; merged: boolean; texts: boolean } => {
      const row = ws.getRow(r);
      let count = 0;
      let merged = false;
      let texts = true;
      for (let c = 1; c <= Math.max(colCount, row.cellCount); c++) {
        const cell = row.getCell(c);
        if (cell.isMerged && cell.master.address !== cell.address) {
          merged = true;
          continue;
        }
        const v = normalizeExcelCell(cell.value);
        if (v !== null && v !== undefined && String(v).trim() !== "") {
          count++;
          if (typeof v !== "string") texts = false;
        }
      }
      return { count, merged, texts };
    };
    let headerRowIdx = 1;
    const scanLimit = Math.min(10, ws.rowCount);
    for (let r = 1; r <= scanLimit; r++) {
      const { count: nonEmpty, merged } = filledCells(r);
      if (nonEmpty >= 2) {
        headerRowIdx = r;
        // group labels merged over the real headers ("Customer" over First Name, Last Name): the next row names the columns
        const next = r + 1 <= ws.rowCount ? filledCells(r + 1) : undefined;
        if (merged && next && next.texts && next.count > nonEmpty) headerRowIdx = r + 1;
        break;
      }
      if (nonEmpty === 1 && r === 1) {
        headerRowIdx = r;
      }
    }

    const headerRow = ws.getRow(headerRowIdx);
    const effectiveColCount = Math.max(colCount, headerRow.cellCount);
    const headers: string[] = [];
    const seenHeaders = new Map<string, number>();
    for (let c = 1; c <= effectiveColCount; c++) {
      const v = normalizeExcelCell(headerRow.getCell(c).value);
      const base = v && String(v).trim() ? columnKey(String(v).trim()) : `Column_${c}`;
      const count = (seenHeaders.get(base) ?? 0) + 1;
      seenHeaders.set(base, count);
      headers.push(count === 1 ? base : `${base}_${count}`);
    }

    const rows: Row[] = [];
    for (let r = headerRowIdx + 1; r <= ws.rowCount; r++) {
      const excelRow = ws.getRow(r);
      const obj: Row = {};
      let hasData = false;
      for (let c = 1; c <= headers.length; c++) {
        const val = normalizeExcelCell(excelRow.getCell(c).value);
        if (val !== null && val !== undefined && String(val).trim() !== "") {
          hasData = true;
        }
        obj[headers[c - 1]] = val;
      }
      if (hasData) rows.push(obj);
    }

    tables.push(
      normalizeTableCells({
        sheetName: ws.name,
        headers,
        rows
      })
    );
  }

  return tables;
}

export async function writeXlsxBuffer(tables: SheetTable[], batchSize = 2000): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Swaparang";
  wb.lastModifiedBy = "Swaparang";
  wb.company = "";

  const usedNames = new Set<string>();
  const safeBatch = Math.max(100, batchSize);
  for (const t of tables) {
    let baseName = (t.sheetName || "Cloaked").replace(/[\\/*?:[\]]/g, "_").trim() || "Cloaked";
    baseName = baseName.slice(0, 31);
    let sheetName = baseName;
    let suffix = 2;
    while (usedNames.has(sheetName.toLowerCase())) {
      const tag = `_${suffix++}`;
      sheetName = `${baseName.slice(0, 31 - tag.length)}${tag}`;
    }
    usedNames.add(sheetName.toLowerCase());

    const ws = wb.addWorksheet(sheetName);
    if (t.headers.length === 0) continue;
    ws.addRow(t.headers);
    for (let i = 0; i < t.rows.length; i += safeBatch) {
      const slice = t.rows.slice(i, i + safeBatch).map((row) => t.headers.map((h) => row[h] ?? null));
      ws.addRows(slice);
    }
  }

  const out = await wb.xlsx.writeBuffer();
  return Buffer.from(out);
}
