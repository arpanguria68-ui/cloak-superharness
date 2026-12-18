// SPDX-License-Identifier: AGPL-3.0-only
import { encodeWithTables, tableRowLimit } from "./text-tables.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ToolListChangedNotificationSchema,
  type CallToolResult,
  type Tool
} from "@modelcontextprotocol/sdk/types.js";
import { SwaparangState } from "./cache.js";
import { SwaparangEngine } from "./engine.js";
import { currentToolName, toolNames } from "./legacy-names.js";
import { decodeText } from "./decoder.js";
import { encodeText } from "./encoder.js";
import type { TextModelSeeder } from "./text-model.js";
import { PdfError } from "./pdf.js";
import { isWord, readWord } from "./word.js";
import { activeProfiles, effectiveHandling, labelFor, summarise } from "./compliance.js";
import { type ColumnClassifier, shapeOf, uncertainEvidence, verdictsToRules } from "./column-model.js";
import { classifyColumns, ontology } from "./context.js";
import { noteOpenLabels } from "./open-labels.js";
import { SchemaStore, schemaFingerprint } from "./schema-store.js";
import { sampleRows } from "./stream.js";
import { ingestAnyInput, normalizeTableCells, serializeToCsv } from "./formats.js";
import { DEFAULT_RULES, evaluateText, guardRequest, type GuardRule } from "./guardrails.js";
import type { ColumnProfile, ColumnRule, Row, SheetTable } from "./types.js";

/**
 * Swaparang as an MCP server.
 *
 * Local tools: swaparang_file reads a file from a shared folder and returns it with personal data swapped
 * for consistent fakes (the model never sees the real file); reveal_to_file writes the model's text
 * to a local file with the fakes turned back into real values (the real values never go back to the model).
 *
 * Proxy mode: wraps another MCP server (a database, CRM, file store). Its tools are re-exposed under
 * the same names; fake values in the model's arguments are restored before the call, and every result
 * is guarded (indirect prompt injection, secrets) and cloaked before the model sees it.
 */

export interface SwaparangMcpOptions {
  state: SwaparangState;
  /** folders swaparang_file may read from and reveal_to_file may write to; none = file tools refuse */
  roots?: string[];
  /** guardrails applied to files and wrapped tool results ("data" scope); defaults to the built-in set */
  rules?: GuardRule[];
  /** connected client for the wrapped MCP server */
  downstream?: Client;
  /** pass images, audio and binary resources from the wrapped server through (they are not cloaked) */
  allowImages?: boolean;
  version?: string;
  /** tool names (or globs like "get_*") the model may call; default all */
  allowTools?: string[];
  /** tool names (or globs like "delete_*") hidden from the model and refused */
  denyTools?: string[];
  /** expose only wrapped tools marked readOnlyHint, and no reveal_to_file */
  readOnly?: boolean;
  /** value-free audit sink: one record per tool call */
  audit?: (record: AuditRecord) => void;
  /** who is using this server, written to the audit log */
  actor?: string;
  /** remembered column decisions per schema (set by the user with set_column_rules / ask_column_rules) */
  schemaStore?: SchemaStore;
  /** local model consulted for columns the rules are unsure about (tighten only) */
  classifier?: ColumnClassifier;
  /** let the classifier see up to 5 sample values per uncertain column (local endpoints only) */
  classifierSamples?: boolean;
  /** before cloaking a file with uncertain columns and no saved decision, ask the user (MCP elicitation) */
  askUncertain?: boolean;
  /** allow the user to mark a confidently detected sensitive column "keep" (off by default) */
  allowKeepSensitive?: boolean;
  /** local text / decision model for free text: what it finds is cloaked along with the rules' finds */
  textModel?: TextModelSeeder;
  /** run over every cell of a spreadsheet before it is cloaked (the user's Always-hide words and patterns) */
  tableSeeder?: (tables: SheetTable[], state: SwaparangState) => Promise<unknown>;
}

/** One audit line per tool call. Never holds a value, a file path or a tool argument. */
export interface AuditRecord {
  ts: string;
  actor?: string;
  tool: string;
  wrappedTool?: string;
  outcome: "ok" | "error" | "denied" | "guardrail_blocked";
  ms: number;
  /** distinct personal values in the result, by identifier type */
  protected: Record<string, number>;
  suppressed: number;
  argsRestored: number;
  guardFindings: number;
  file?: { ext: string; bytes: number; pathHash: string };
  profiles: string[];
}

/** Audit sink appending JSON lines to a file (mode 0600), rotated to <file>.1 when it passes maxBytes */
export function jsonlAudit(file: string, maxBytes = 20 * 1024 * 1024): (r: AuditRecord) => void {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  return (r) => {
    try {
      // another process may have rotated it just now: that must not cost this line
      if (fs.existsSync(file) && fs.statSync(file).size > maxBytes) fs.renameSync(file, `${file}.1`);
    } catch (err) {
      console.error("[swaparang-mcp] audit rotation failed:", (err as Error).message);
    }
    try {
      fs.appendFileSync(file, JSON.stringify(r) + "\n", { mode: 0o600 });
    } catch (err) {
      console.error("[swaparang-mcp] audit write failed:", (err as Error).message);
    }
  };
}

function globToRegex(g: string): RegExp {
  return new RegExp(`^${g.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
}

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const DEFAULT_ROWS = 2000;
const MAX_ROWS = 20_000;
const MAX_CHARS = 400_000;
const TABLE_EXT = /\.(xlsx|xlsm|csv|tsv|json|jsonl|ndjson|xml|sql)$/i;
const TEXT_EXT = /\.(txt|md|markdown|log)$/i;

const LOCAL_TOOLS: Tool[] = [
  {
    name: "swaparang_file",
    title: "Read a file with personal data hidden",
    description:
      "Read a spreadsheet or text file from a folder shared with Swaparang (xlsx, csv, tsv, json, xml, sql, txt, md). " +
      "Names, emails, phones, IDs, account numbers and other personal values are replaced with consistent fakes, " +
      "and amounts become ranges, so you can analyse the data without seeing the real values. " +
      "The same real value always gets the same fake, so totals, joins and comparisons still work.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path, absolute or relative to the first shared folder" },
        sheet: { type: "string", description: "Only this sheet (spreadsheets with several sheets)" },
        max_rows: { type: "integer", minimum: 1, maximum: MAX_ROWS, description: `Rows per sheet to return (default ${DEFAULT_ROWS})` }
      },
      required: ["path"]
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: "reveal_to_file",
    title: "Save a result with the real values restored",
    description:
      "Write text you produced (a report, email draft, CSV) to a local file in a shared folder, with every fake value " +
      "turned back into the real one. Use this when the user needs a document with real names and details. " +
      "The real values are written only to the file and are not shown to you.",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string", description: "Text using the fake values exactly as you received them" },
        path: { type: "string", description: "Where to save, absolute or relative to the first shared folder" },
        overwrite: { type: "boolean", description: "Replace the file if it already exists (default false)" }
      },
      required: ["content", "path"]
    },
    // destructive: with overwrite it replaces an existing file
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
  },
  {
    name: "swaparang_status",
    title: "Swaparang status",
    description: "Show the shared folders, the wrapped server's tools and how many values Swaparang is protecting.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: "list_files",
    title: "List files Swaparang can read",
    description: "List the files in the folders shared with Swaparang (names, sizes, dates; no contents). Results saved with reveal_to_file appear here too.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: "inspect_file",
    title: "Show how Swaparang will treat each column",
    description:
      "List the columns of a spreadsheet in a shared folder with the type Swaparang detected, how sure it is, how the column " +
      "will be handled, and the shape of its values (A = letter, 0 = digit). No real values are returned. Use it before " +
      "swaparang_file when the user wants to choose which columns are hidden, kept, generalised or removed.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, sheet: { type: "string" } },
      required: ["path"]
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  },
  {
    name: "set_column_rules",
    title: "Set how columns are treated",
    description:
      "Record the user's decision for columns of a file (or of any file with the same columns): cloak (swap for consistent " +
      "fakes, optionally as a given type such as PersonName or City), keep (send as is), generalise (numbers to bands, dates " +
      "to years) or remove. Only call this with choices the user made. Saved per set of column headers, so later exports " +
      "with the same columns reuse them. Some choices may be refused by the administrator's policy.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "A file in a shared folder that has these columns" },
        sheet: { type: "string" },
        rules: {
          type: "array",
          items: {
            type: "object",
            properties: {
              column: { type: "string" },
              action: { type: "string", enum: ["cloak", "keep", "generalise", "remove"] },
              type: { type: "string", description: "Optional data type for cloak, e.g. PersonName, City, CompanyName, CustomerId" }
            },
            required: ["column", "action"]
          }
        },
        remember: { type: "boolean", description: "Save for future files with the same columns (default true)" }
      },
      required: ["path", "rules"]
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
  },
  {
    name: "ask_column_rules",
    title: "Ask the user how to treat columns",
    description:
      "Ask the user directly (a form in their app, not through you) how to treat the columns Swaparang is unsure about, or all " +
      "columns. Their answers are saved like set_column_rules. If their app cannot show forms, you get the list of columns " +
      "to ask about in the chat instead.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        sheet: { type: "string" },
        columns: { type: "string", enum: ["uncertain", "all"], description: "Which columns to ask about (default uncertain)" }
      },
      required: ["path"]
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
  },
  {
    name: "compliance_report",
    title: "Compliance report",
    description:
      "Summarise, without any values, which kinds of personal data Swaparang has protected in this session, grouped by " +
      "identifier type and by regulation (HIPAA Safe Harbor categories, GDPR, PCI DSS, DPDP and others).",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false }
  }
];
const LOCAL_NAMES = new Set(LOCAL_TOOLS.flatMap((t) => toolNames(t.name)));

const INSTRUCTIONS =
  "Swaparang hides personal data. Names, emails, phone numbers, IDs and amounts in tool results are consistent fakes " +
  "(the same person always has the same fake). Use those values exactly as given, including in later tool calls: " +
  "Swaparang turns them back into the real values before the wrapped tool runs. Never guess or ask for the real values. " +
  "When the user needs a document with the real details, write it with the fake values and save it with reveal_to_file.";

class ToolError extends Error {}

const text = (t: string, isError = false): CallToolResult => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });

function isInside(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Rows of primitives only: anything nested is cloaked as free text instead */
function asFlatTable(value: unknown): SheetTable | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const headers: string[] = [];
  const seen = new Set<string>();
  for (const row of value) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return null;
    for (const [k, v] of Object.entries(row)) {
      if (v !== null && typeof v === "object") return null;
      if (!seen.has(k)) {
        seen.add(k);
        headers.push(k);
      }
    }
  }
  return { sheetName: "result", headers, rows: value as Row[] };
}

/** The requested sheet; a single-sheet file (CSV, JSON) is used whatever sheet name the model guessed */
function pickSheets(tables: SheetTable[], sheet: unknown): SheetTable[] {
  if (typeof sheet !== "string" || !sheet) return tables;
  const exact = tables.filter((t) => t.sheetName === sheet);
  if (exact.length) return exact;
  const loose = tables.filter((t) => t.sheetName.toLowerCase() === sheet.trim().toLowerCase());
  if (loose.length) return loose;
  return tables.length === 1 ? tables : [];
}

function renderSheet(file: string, sheet: string, csv: string, shown: number, total: number): string {
  let note = shown < total ? `first ${shown} of ${total} rows` : `${total} rows`;
  if (csv.length > MAX_CHARS) {
    csv = csv.slice(0, MAX_CHARS);
    csv = csv.slice(0, csv.lastIndexOf("\n"));
    note = `truncated to ${MAX_CHARS} characters of ${total} rows`;
  }
  return `[File: ${file}, sheet "${sheet}" (${note})]\n${csv}`;
}

export function createSwaparangMcpServer(opts: SwaparangMcpOptions): Server {
  const { state, downstream } = opts;
  const rules = opts.rules ?? DEFAULT_RULES;
  const dataRules = rules.filter((r) => r.enabled && r.scopes.includes("data"));
  const roots = (opts.roots ?? []).map((r) => fs.realpathSync(path.resolve(r)));
  // as given and as resolved (a root reached through a link or junction is accepted both ways)
  const anyRoots = [...roots, ...(opts.roots ?? []).map((r) => path.resolve(r))];
  const engine = new SwaparangEngine(state);
  const stats = { files: 0, reveals: 0, proxiedCalls: 0, argsRestored: 0, guardFindings: 0, denied: 0 };
  /** distinct values protected per identifier type, summed over calls (for compliance_report) */
  const sessionCounts: Record<string, number> = {};
  const allow = (opts.allowTools ?? []).map(globToRegex);
  const deny = (opts.denyTools ?? []).map(globToRegex);
  const ALWAYS = new Set(["swaparang_status", "compliance_report"]);
  const permitted = (name: string, tool?: Tool) => {
    if (ALWAYS.has(name)) return true;
    // rules written for a tool's old name still apply to it
    if (deny.some((r) => toolNames(name).some((n) => r.test(n)))) return false;
    if (allow.length > 0 && !allow.some((r) => toolNames(name).some((n) => r.test(n)))) return false;
    if (opts.readOnly && (name === "reveal_to_file" || (!LOCAL_NAMES.has(name) && tool?.annotations?.readOnlyHint !== true))) return false;
    return true;
  };
  const sessionRules = new Map<string, Record<string, ColumnRule>>();
  const ruleStats = { userRules: 0, modelColumns: 0, asked: 0 };
  /** per-call tallies, reset by the CallTool handler */
  let call = { argsRestored: 0, guardFindings: 0, file: undefined as AuditRecord["file"] };
  /** exposed name -> wrapped server's name */
  let downstreamNames = new Map<string, string>();

  const server = new Server(
    { name: "swaparang", title: "Swaparang privacy layer", version: opts.version ?? "0.1.0" },
    { capabilities: { tools: { listChanged: true } }, instructions: INSTRUCTIONS }
  );

  // ------------------------------------------------------------- paths

  function resolveExisting(p: string): string {
    if (roots.length === 0) throw new ToolError("No folders are shared with Swaparang. Start it with --root <folder>.");
    const abs = path.isAbsolute(p) ? p : path.resolve(roots[0], p);
    // Refuse paths outside the shared folders before touching the disk, so the answer never says
    // whether a file outside them exists
    if (!anyRoots.some((r) => isInside(r, path.resolve(abs)))) throw new ToolError("That path is outside the folders shared with Swaparang.");
    let real: string;
    try {
      real = fs.realpathSync(abs);
    } catch {
      throw new ToolError(`File not found: ${p}`);
    }
    if (!roots.some((r) => isInside(r, real))) throw new ToolError("That path is outside the folders shared with Swaparang.");
    return real;
  }

  function resolveTarget(p: string): string {
    if (roots.length === 0) throw new ToolError("No folders are shared with Swaparang. Start it with --root <folder>.");
    const abs = path.isAbsolute(p) ? p : path.resolve(roots[0], p);
    if (!anyRoots.some((r) => isInside(r, path.resolve(abs)))) throw new ToolError("That path is outside the folders shared with Swaparang.");
    let dir: string;
    try {
      dir = fs.realpathSync(path.dirname(abs));
    } catch {
      throw new ToolError(`Folder not found: ${path.dirname(p)}`);
    }
    const target = path.join(dir, path.basename(abs));
    if (!roots.some((r) => isInside(r, target)) || target === dir) throw new ToolError("That path is outside the folders shared with Swaparang.");
    if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) throw new ToolError("Refusing to write through a symbolic link.");
    return target;
  }

  // ------------------------------------------------------------- cloaking

  /** Guard then cloak one piece of untrusted text; JSON row arrays get the column-aware table path */
  async function cloakData(input: string): Promise<string> {
    const ev = dataRules.length ? evaluateText(input, "data", dataRules) : { text: input, findings: [], blocked: false, blockedBy: undefined };
    stats.guardFindings += ev.findings.length;
    call.guardFindings += ev.findings.length;
    if (ev.blocked) throw new ToolError(`[Withheld by Swaparang guardrail: ${ev.blockedBy?.name}]`);
    const t = ev.text;
    const trimmed = t.trim();
    if (trimmed.startsWith("[")) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = undefined;
      }
      const table = asFlatTable(parsed);
      if (table) {
        const norm = normalizeTableCells(table);
        const { rules: columnRules } = await rulesForTable(norm);
        const out = await engine.cloakTable(norm, { columnRules });
        return JSON.stringify(out.cloakedRows, null, /\n/.test(trimmed) ? 2 : undefined);
      }
    }
    if (opts.textModel) {
      try {
        await opts.textModel([t], state);
      } catch (e) {
        throw new ToolError((e as Error).message);
      }
    }
    return (await encodeWithTables(t, state, { maxRows: tableRowLimit() })).cloaked;
  }

  async function cloakDeep(v: unknown): Promise<unknown> {
    if (typeof v === "string") return (await encodeWithTables(v, state)).cloaked;
    if (Array.isArray(v)) return Promise.all(v.map(cloakDeep));
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) out[k] = await cloakDeep(x);
      return out;
    }
    return v;
  }

  function decodeDeep(v: unknown): unknown {
    if (typeof v === "string") {
      const d = decodeText(v, state);
      stats.argsRestored += d.restoredCount;
      call.argsRestored += d.restoredCount;
      return d.restored;
    }
    if (Array.isArray(v)) return v.map(decodeDeep);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decodeDeep(x)]));
    return v;
  }

  async function cloakResult(res: CallToolResult): Promise<CallToolResult> {
    const withheld = (what: string) => ({ type: "text" as const, text: `[${what} withheld by Swaparang]` });
    const content: CallToolResult["content"] = [];
    for (const item of res.content ?? []) {
      if (item.type === "text") content.push({ ...item, text: await cloakData(item.text) });
      else if (item.type === "image" || item.type === "audio") content.push(opts.allowImages ? item : withheld(item.type === "image" ? "Image" : "Audio"));
      else if (item.type === "resource") {
        const r = item.resource;
        if ("text" in r && typeof r.text === "string") content.push({ ...item, resource: { ...r, text: await cloakData(r.text) } });
        else content.push(opts.allowImages ? item : withheld("Binary resource"));
      } else if (item.type === "resource_link") {
        content.push({
          ...item,
          name: (await encodeText(item.name, state)).cloaked,
          ...(item.description ? { description: (await encodeText(item.description, state)).cloaked } : {})
        });
      } else content.push(withheld("Unsupported content"));
    }
    // Structured output skips the text path's column-aware cloaking (amounts would pass as numbers),
    // so it is turned into cloaked text; the exposed tools carry no outputSchema for the same reason.
    if (res.structuredContent !== undefined && !(res.content ?? []).some((c) => c.type === "text")) {
      content.push({ type: "text", text: await cloakData(JSON.stringify(res.structuredContent, null, 2)) });
    }
    return { content, ...(res.isError ? { isError: true } : {}) };
  }

  // ------------------------------------------------------------- wrapped server

  async function downstreamTools(): Promise<Tool[]> {
    if (!downstream) return [];
    const all: Tool[] = [];
    let cursor: string | undefined;
    do {
      const page = await downstream.listTools(cursor ? { cursor } : undefined);
      all.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    const names = new Map<string, string>();
    const exposed = all.filter((t) => permitted(LOCAL_NAMES.has(t.name) ? `upstream_${t.name}` : t.name, t)).map((t) => {
      const name = LOCAL_NAMES.has(t.name) ? `upstream_${t.name}` : t.name;
      names.set(name, t.name);
      const { outputSchema: _drop, ...rest } = t;
      return {
        ...rest,
        name,
        description: `${t.description ?? ""}\n\n(Through Swaparang: personal data in the result is replaced with consistent fakes; pass those fakes back as-is and Swaparang restores them for this tool.)`.trim()
      };
    });
    downstreamNames = new Map([...names].filter(([n]) => exposed.some((t) => t.name === n)));
    return exposed;
  }

  if (downstream) {
    downstream.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      await server.sendToolListChanged().catch(() => undefined);
    });
  }

  async function callDownstream(name: string, args: Record<string, unknown> | undefined): Promise<CallToolResult> {
    if (!downstreamNames.has(name)) await downstreamTools();
    const target = downstreamNames.get(name);
    if (!target || !downstream) throw new ToolError(`Unknown tool: ${name}`);
    stats.proxiedCalls++;
    let res: CallToolResult;
    try {
      res = (await downstream.callTool({ name: target, arguments: decodeDeep(args ?? {}) as Record<string, unknown> })) as CallToolResult;
    } catch (err) {
      // the wrapped server's error text can quote real values ("customer x@y.in not found")
      throw new ToolError(await cloakData(String((err as Error).message ?? err)));
    }
    return cloakResult(res);
  }

  // ------------------------------------------------------------- local tools

  // ------------------------------------------------------------- column rules

  const profilesFor = (t: SheetTable) => classifyColumns(t.headers, sampleRows(t.rows, 60));

  function savedRules(t: SheetTable): Record<string, ColumnRule> {
    return { ...(opts.schemaStore?.get(t.headers)?.rules ?? {}), ...(sessionRules.get(schemaFingerprint(t.headers)) ?? {}) };
  }

  /** User / policy decisions, plus the local model's tighten-only verdicts for the remaining uncertain columns */
  async function rulesForTable(t: SheetTable, profiles = profilesFor(t)): Promise<{ rules: Record<string, ColumnRule>; fromUser: number; fromModel: number }> {
    const saved = savedRules(t);
    let model: Record<string, ColumnRule> = {};
    if (opts.classifier) {
      const ev = uncertainEvidence(t.headers, sampleRows(t.rows, 60), profiles.filter((p) => !saved[p.name]), opts.classifierSamples);
      if (ev.length > 0) {
        try {
          model = verdictsToRules(await opts.classifier(ev), profiles, 0.6, ev);
          ruleStats.modelColumns += Object.keys(model).length;
        } catch (err) {
          console.error("[swaparang-mcp] column classifier unavailable:", (err as Error).message);
        }
      }
    }
    return { rules: { ...model, ...saved }, fromUser: Object.keys(saved).length, fromModel: Object.keys(model).filter((k) => !saved[k]).length };
  }

  /** Why a choice is refused, or null. Users can always tighten; loosening a confident sensitive column needs the policy. */
  /**
   * Keep is refused for a column the rules place as an identifying type (sure or probable, not a
   * low-confidence guess on generic text) or the local model flagged as sensitive. In a short file the
   * rules are rarely "sure" about a name column, so "probable" must count too.
   */
  function refusal(p: ColumnProfile, r: ColumnRule, modelFlagged = false): string | null {
    if (r.concept && !Object.hasOwn(ontology.concepts, r.concept)) return `unknown type "${r.concept}"`;
    if (opts.allowKeepSensitive) return null;
    const base = ontology.concepts[p.concept]?.handling ?? "replace";
    const enforced = effectiveHandling(p.concept, base) !== base;
    const identifying = p.tier >= 3 && p.handling !== "passthrough" && p.concept !== "FreeText" && p.action !== "ignore";
    if (r.action === "keep" && (enforced || identifying || modelFlagged)) {
      const why = modelFlagged && !identifying && !enforced ? "the local model flagged it as personal data" : `detected as ${labelFor(p.concept)}`;
      return `${why}; sending it unmasked is not allowed by the Swaparang policy`;
    }
    if ((r.action === "cloak" || r.action === "generalise") && p.handling === "suppress") return `${labelFor(p.concept)} is always removed`;
    return null;
  }

  async function applyRules(t: SheetTable, input: ColumnRule[] | Array<{ column: string; action: ColumnRule["action"]; type?: string }>, remember: boolean, name: string) {
    const profileList = profilesFor(t);
    const profiles = new Map(profileList.map((p) => [p.name, p]));
    // the model's verdicts (cached after the first read) also protect columns from "keep"
    const flagged = new Set(opts.classifier ? Object.entries((await rulesForTable(t, profileList)).rules).filter(([, r]) => r.source === "model").map(([c]) => c) : []);
    // Last line of defence for "keep": scan sample values in a throwaway vault; if most would be swapped
    // as personal data (names, emails, IDs), the column is not sent unmasked whatever its label says
    const looksPersonal = async (column: string) => {
      const vals = t.rows.map((r) => r[column]).filter((v) => v !== null && v !== undefined && String(v).trim() !== "").slice(0, 20).map(String);
      if (vals.length === 0) return false;
      const probe = new SwaparangState({ salt: "keep-probe" });
      let changed = 0;
      for (const v of vals) if ((await encodeText(v, probe)).cloaked !== v) changed++;
      return changed / vals.length >= 0.5;
    };
    const accepted: Record<string, ColumnRule> = {};
    const refused: string[] = [];
    for (const raw of input as Array<{ column: string; action: ColumnRule["action"]; type?: string }>) {
      const p = profiles.get(raw.column);
      if (!p) {
        refused.push(`${raw.column}: no such column`);
        continue;
      }
      if (!["cloak", "keep", "generalise", "remove"].includes(raw.action)) {
        refused.push(`${raw.column}: unknown action "${raw.action}"`);
        continue;
      }
      const rule: ColumnRule = { action: raw.action, ...(raw.type ? { concept: raw.type } : {}), source: "user" };
      let why = refusal(p, rule, flagged.has(raw.column));
      if (!why && rule.action === "keep" && !opts.allowKeepSensitive && (await looksPersonal(raw.column))) {
        why = "its values look like personal data; sending it unmasked is not allowed by the Swaparang policy";
      }
      if (why) refused.push(`${raw.column}: ${why}`);
      else accepted[raw.column] = rule;
    }
    if (Object.keys(accepted).length > 0) {
      if (remember && opts.schemaStore) opts.schemaStore.set(t.headers, accepted, { name, by: opts.actor });
      else sessionRules.set(schemaFingerprint(t.headers), { ...(sessionRules.get(schemaFingerprint(t.headers)) ?? {}), ...accepted });
      ruleStats.userRules += Object.keys(accepted).length;
    }
    return { accepted, refused };
  }

  async function loadTable(args: Record<string, unknown>): Promise<{ name: string; tables: SheetTable[] }> {
    if (typeof args.path !== "string" || !args.path.trim()) throw new ToolError("path is required.");
    const real = resolveExisting(args.path);
    const st = fs.statSync(real);
    if (!st.isFile()) throw new ToolError("That path is not a file.");
    if (st.size > MAX_FILE_BYTES) throw new ToolError(`File is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
    const name = path.basename(real);
    if (!TABLE_EXT.test(name)) throw new ToolError("Column rules apply to spreadsheets and data files (xlsx, csv, tsv, json, xml, sql).");
    const tables = await ingestAnyInput(fs.readFileSync(real), name);
    const wanted = pickSheets(tables, args.sheet);
    if (wanted.length === 0) throw new ToolError(`No sheet named "${String(args.sheet)}". Sheets: ${tables.map((t) => t.sheetName).join(", ")}`);
    return { name, tables: wanted };
  }

  function describeColumns(t: SheetTable) {
    const saved = savedRules(t);
    return profilesFor(t).map((p) => ({
      column: p.name,
      detected: labelFor(p.concept),
      type: p.concept,
      handling: saved[p.name] ? `${saved[p.name].action} (your rule)` : p.action === "ignore" ? "scanned cell by cell" : p.handling,
      certainty: p.action === "auto" ? "sure" : p.action === "review" ? "probable" : "unsure",
      confidence: p.confidence,
      looksLike: [...new Set(t.rows.slice(0, 60).map((r) => r[p.name]).filter((v) => v !== null && v !== undefined && String(v).trim() !== "").map(shapeOf))].slice(0, 3)
    }));
  }

  function listFiles(): CallToolResult {
    if (roots.length === 0) throw new ToolError("No folders are shared with Swaparang.");
    const out = roots.map((root) => ({
      folder: roots.length > 1 ? root : undefined,
      files: fs.readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isFile() && !d.name.startsWith("."))
        .slice(0, 500)
        .map((d) => {
          const st = fs.statSync(path.join(root, d.name));
          return { name: d.name, bytes: st.size, modified: st.mtime.toISOString().slice(0, 16) };
        })
    }));
    return text(JSON.stringify(out.length === 1 ? out[0].files : out, null, 2));
  }

  async function inspectFile(args: Record<string, unknown>): Promise<CallToolResult> {
    const { name, tables } = await loadTable(args);
    const out = tables.map((t) => ({
      sheet: t.sheetName,
      rows: t.rows.length,
      savedRules: !!opts.schemaStore?.get(t.headers),
      columns: describeColumns(t)
    }));
    return text(
      `[Columns of ${name}: values are never shown, "looksLike" is their shape (A = letter, 0 = digit)]\n${JSON.stringify(out, null, 2)}\n` +
        "To change how columns are treated, ask the user and call set_column_rules, or call ask_column_rules to ask them with a form."
    );
  }

  async function setColumnRules(args: Record<string, unknown>): Promise<CallToolResult> {
    const { name, tables } = await loadTable(args);
    if (!Array.isArray(args.rules) || args.rules.length === 0) throw new ToolError("rules must be a non-empty list.");
    const remember = args.remember !== false;
    const lines: string[] = [];
    for (const t of tables) {
      const mine = (args.rules as Array<{ column: string }>).filter((r) => t.headers.includes(r.column));
      if (mine.length === 0) continue;
      const { accepted, refused } = await applyRules(t, mine as never, remember, `${name} / ${t.sheetName}`);
      lines.push(`${t.sheetName}: ${Object.entries(accepted).map(([c, r]) => `${c} = ${r.action}${r.concept ? ` as ${r.concept}` : ""}`).join(", ") || "nothing changed"}`);
      if (refused.length) lines.push(`Refused: ${refused.join("; ")}`);
    }
    const unknown = (args.rules as Array<{ column: string }>).filter((r) => !tables.some((t) => t.headers.includes(r.column))).map((r) => r.column);
    if (unknown.length) lines.push(`Not found: ${unknown.join(", ")}`);
    lines.push(remember && opts.schemaStore ? "Saved for files with the same columns." : "Applied for this session.");
    return text(lines.join("\n"));
  }

  const ACTION_CHOICES = [
    { const: "cloak", title: "Hide: swap for consistent fakes" },
    { const: "keep", title: "Keep as is" },
    { const: "generalise", title: "Generalise: numbers to bands, dates to years" },
    { const: "remove", title: "Remove" }
  ];

  /** Ask the user with an MCP form. Returns null when their app cannot show forms. */
  async function elicitRules(t: SheetTable, name: string, which: "uncertain" | "all"): Promise<string | null> {
    if (!server.getClientCapabilities()?.elicitation) return null;
    const saved = savedRules(t);
    const targets = profilesFor(t).filter((p) => (which === "all" || p.action !== "auto") && !saved[p.name]).slice(0, 15);
    if (targets.length === 0) return "No columns need a decision.";
    const shapes = new Map(describeColumns(t).map((c) => [c.column, c.looksLike]));
    const properties: Record<string, unknown> = {};
    targets.forEach((p, i) => {
      properties[`c${i}`] = {
        type: "string",
        title: p.name,
        description: `Swaparang thinks: ${labelFor(p.concept)} (${Math.round(p.confidence * 100)}% sure). Values look like: ${(shapes.get(p.name) ?? []).join("  |  ")}`,
        oneOf: ACTION_CHOICES,
        default: "cloak"
      };
    });
    properties.remember = { type: "boolean", title: "Remember for files with these columns", default: true };
    ruleStats.asked++;
    const res = await server.elicitInput({
      mode: "form",
      message: `How should Swaparang treat ${targets.length} column(s) of ${name} (sheet "${t.sheetName}")? The AI model never sees these values or this form.`,
      requestedSchema: { type: "object", properties } as never
    });
    if (res.action !== "accept" || !res.content) return "The user did not choose; uncertain columns stay scanned cell by cell.";
    const choices = targets
      .map((p, i) => ({ column: p.name, action: res.content?.[`c${i}`] as ColumnRule["action"] }))
      .filter((c) => typeof c.action === "string");
    const { accepted, refused } = await applyRules(t, choices, res.content.remember !== false, `${name} / ${t.sheetName}`);
    return `The user set ${Object.keys(accepted).length} column rule(s): ${Object.entries(accepted).map(([c, r]) => `${c} = ${r.action}`).join(", ")}` + (refused.length ? `. Refused: ${refused.join("; ")}` : "");
  }

  async function askColumnRules(args: Record<string, unknown>): Promise<CallToolResult> {
    const { name, tables } = await loadTable(args);
    const which = args.columns === "all" ? "all" : "uncertain";
    const lines: string[] = [];
    for (const t of tables) {
      const done = await elicitRules(t, name, which);
      if (done !== null) {
        lines.push(`${t.sheetName}: ${done}`);
        continue;
      }
      const cols = describeColumns(t).filter((c) => which === "all" || c.certainty !== "sure");
      lines.push(
        `${t.sheetName}: the user's app cannot show forms. Ask the user in the chat how to treat these columns ` +
          `(cloak, keep, generalise or remove), then call set_column_rules with their answers:\n` +
          cols.map((c) => `- ${c.column}: Swaparang thinks ${c.detected} (${c.certainty}), looks like ${c.looksLike.join(" | ")}`).join("\n")
      );
    }
    return text(lines.join("\n\n"));
  }

  /** Opened once: the file that was checked is the file that is read, also if another takes its place meanwhile */
  function readOnce(real: string): Buffer {
    let fd: number;
    try {
      fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0)); // a pipe must not keep us waiting
    } catch (e) {
      if (/^(?:EISDIR|ENXIO)$/.test((e as NodeJS.ErrnoException).code ?? "")) throw new ToolError("That path is not a file.");
      throw e;
    }
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) throw new ToolError("That path is not a file.");
      if (st.size > MAX_FILE_BYTES) throw new ToolError(`File is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
      return fs.readFileSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  async function cloakFile(args: Record<string, unknown>): Promise<CallToolResult> {
    if (typeof args.path !== "string" || !args.path.trim()) throw new ToolError("path is required.");
    const real = resolveExisting(args.path);
    const file = readOnce(real);
    const name = path.basename(real);
    call.file = { ext: path.extname(name).toLowerCase(), bytes: file.length, pathHash: crypto.createHash("sha256").update(real).digest("hex").slice(0, 16) };
    const maxRows = Math.min(MAX_ROWS, Math.max(1, Number.isInteger(args.max_rows) ? (args.max_rows as number) : DEFAULT_ROWS));
    stats.files++;

    if (TEXT_EXT.test(name) || isWord(name)) {
      let plain: string;
      try {
        plain = isWord(name) ? readWord(file).text : file.toString("utf8");
      } catch (e) {
        throw e instanceof PdfError ? new ToolError(e.message) : e;
      }
      const body = await cloakData(plain);
      const shown = body.length > MAX_CHARS ? body.slice(0, MAX_CHARS) : body;
      return text(`[File: ${name} (${shown.length < body.length ? `first ${MAX_CHARS} of ` : ""}${body.length} characters)]\n${shown}`);
    }
    if (!TABLE_EXT.test(name)) throw new ToolError("Unsupported file type. Swaparang reads xlsx, xlsm, csv, tsv, json, jsonl, xml, sql, docx, txt and md.");

    const tables = await ingestAnyInput(file, name);
    const wanted = pickSheets(tables, args.sheet);
    if (wanted.length === 0) throw new ToolError(`No sheet named "${String(args.sheet)}". Sheets: ${tables.map((t) => t.sheetName).join(", ")}`);
    const limited = wanted.map((t) => ({ ...t, rows: t.rows.slice(0, maxRows) }));
    if (opts.tableSeeder) await opts.tableSeeder(limited, state);
    const pre = guardRequest("", limited, rules);
    stats.guardFindings += pre.report.totalFindings;
    call.guardFindings += pre.report.totalFindings;
    if (pre.report.blocked) throw new ToolError(`[Withheld by Swaparang guardrail: ${pre.report.blockedBy}]`);

    const parts: string[] = [];
    noteOpenLabels(engine.state.vault, pre.tables);
    for (let i = 0; i < pre.tables.length; i++) {
      const t = pre.tables[i];
      let profiles = profilesFor(t);
      const unsure = () => profiles.filter((p) => p.action !== "auto" && !Object.hasOwn(savedRules(t), p.name));
      if (opts.askUncertain && unsure().length > 0 && !opts.schemaStore?.get(t.headers)) {
        const asked = await elicitRules(t, name, "uncertain");
        if (asked) profiles = profilesFor(t);
      }
      const { rules: columnRules, fromUser, fromModel } = await rulesForTable(t, profiles);
      const out = await engine.cloakTable(t, { columnRules });
      const csv = serializeToCsv(out.columns.map((c) => c.name), out.cloakedRows);
      parts.push(renderSheet(name, wanted[i].sheetName, csv, out.cloakedRows.length, wanted[i].rows.length));
      if (fromUser || fromModel) parts.push(`[Swaparang column rules: ${fromUser} set by the user, ${fromModel} from the local model]`);
      const open = unsure().filter((p) => !Object.hasOwn(columnRules, p.name));
      const scanned = open.filter((p) => p.action === "ignore").map((p) => p.name);
      const probable = open.filter((p) => p.action !== "ignore").map((p) => `${p.name} as ${labelFor(p.concept)}`);
      if (scanned.length > 0 || probable.length > 0) {
        parts.push(
          `[Swaparang is not sure about some columns.` +
            (scanned.length ? ` Scanned cell by cell (only values that look personal are swapped): ${scanned.join(", ")}.` : "") +
            (probable.length ? ` Swapped by their probable type: ${probable.join(", ")}.` : "") +
            ` The user can decide with ask_column_rules or set_column_rules.]`
        );
      }
    }
    if (pre.report.totalFindings > 0) parts.push(`[Swaparang guardrails: ${pre.report.totalFindings} finding(s) in the data were redacted or flagged]`);
    return text(parts.join("\n\n"));
  }

  function revealToFile(args: Record<string, unknown>): CallToolResult {
    if (typeof args.content !== "string") throw new ToolError("content is required.");
    if (typeof args.path !== "string" || !args.path.trim()) throw new ToolError("path is required.");
    const target = resolveTarget(args.path);
    const overwrite = args.overwrite === true;
    if (!overwrite && fs.existsSync(target)) throw new ToolError(`${path.basename(target)} already exists. Pass overwrite: true to replace it.`);
    const dec = decodeText(args.content, state);
    fs.writeFileSync(target, dec.restored, { encoding: "utf8", flag: overwrite ? "w" : "wx" });
    stats.reveals++;
    return text(`Saved ${target} with ${dec.restoredCount} value(s) restored. The real values are only in that file.`);
  }

  async function status(): Promise<CallToolResult> {
    const wrapped = downstream ? (await downstreamTools()).map((t) => t.name) : [];
    return text(
      JSON.stringify(
        {
          sharedFolders: roots,
          protectedValues: state.vault.size(),
          wrappedServer: downstream ? downstream.getServerVersion()?.name ?? "connected" : null,
          wrappedTools: wrapped,
          guardrails: dataRules.map((r) => r.name),
          complianceProfiles: activeProfiles(),
          columnRules: { ...ruleStats, savedSchemas: opts.schemaStore?.list().length ?? 0, classifier: !!opts.classifier, askUncertain: !!opts.askUncertain },
          policy: { allowTools: opts.allowTools ?? [], denyTools: opts.denyTools ?? [], readOnly: !!opts.readOnly, audit: !!opts.audit },
          ...stats
        },
        null,
        2
      )
    );
  }

  // ------------------------------------------------------------- handlers

  function complianceReport(): CallToolResult {
    return text(JSON.stringify(summarise(sessionCounts), null, 2));
  }

  /** Distinct protected values in a result, by identifier type (value-free) */
  function tally(res: CallToolResult): { counts: Record<string, number>; suppressed: number } {
    const body = (res.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("\n");
    const counts: Record<string, number> = {};
    for (const rec of state.vault.findCandidateFakesForText(body)) {
      if (body.includes(rec.fake)) counts[rec.concept] = (counts[rec.concept] ?? 0) + 1;
    }
    return { counts, suppressed: body.split("[SUPPRESSED]").length - 1 };
  }

  /** A wrapped tool that exists but the policy hides */
  async function deniedWrapped(name: string): Promise<boolean> {
    if (!downstream) return false;
    if (!downstreamNames.has(name)) await downstreamTools();
    if (downstreamNames.has(name)) return false;
    const raw = await downstream.listTools();
    return raw.tools.some((t) => t.name === name || `upstream_${t.name}` === name);
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...LOCAL_TOOLS.filter((t) => permitted(t.name, t)), ...(await downstreamTools())]
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = currentToolName(req.params.name);
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    const local = LOCAL_NAMES.has(name);
    const t0 = Date.now();
    call = { argsRestored: 0, guardFindings: 0, file: undefined };
    let outcome: AuditRecord["outcome"] = "ok";
    let res: CallToolResult;
    try {
      if (local ? !permitted(name) : await deniedWrapped(name)) {
        stats.denied++;
        outcome = "denied";
        res = text(`The tool "${name}" is blocked by the Swaparang policy set by your administrator.`, true);
      } else if (name === "swaparang_file") res = await cloakFile(args);
      else if (name === "reveal_to_file") res = revealToFile(args);
      else if (name === "swaparang_status") res = await status();
      else if (name === "compliance_report") res = complianceReport();
      else if (name === "inspect_file") res = await inspectFile(args);
      else if (name === "list_files") res = listFiles();
      else if (name === "set_column_rules") res = await setColumnRules(args);
      else if (name === "ask_column_rules") res = await askColumnRules(args);
      else res = await callDownstream(name, args);
    } catch (err) {
      if (err instanceof ToolError) {
        outcome = err.message.startsWith("[Withheld by Swaparang guardrail") ? "guardrail_blocked" : "error";
        res = text(err.message, true);
      } else {
        // unexpected errors: no message (it may hold file contents or real values)
        console.error("[swaparang-mcp]", err);
        outcome = "error";
        res = text("Swaparang could not complete this call. See the Swaparang server log for details.", true);
      }
    }
    if (outcome === "ok" && res.isError) outcome = "error";
    const counted = !["swaparang_status", "compliance_report", "reveal_to_file", "inspect_file", "set_column_rules", "ask_column_rules", "list_files"].includes(name);
    const { counts, suppressed } = counted ? tally(res) : { counts: {}, suppressed: 0 };
    for (const [k, n] of Object.entries(counts)) sessionCounts[k] = (sessionCounts[k] ?? 0) + n;
    opts.audit?.({
      ts: new Date(t0).toISOString(),
      ...(opts.actor ? { actor: opts.actor } : {}),
      tool: local ? name : "wrapped",
      ...(local ? {} : { wrappedTool: name }),
      outcome,
      ms: Date.now() - t0,
      protected: counts,
      suppressed,
      argsRestored: call.argsRestored,
      guardFindings: call.guardFindings,
      ...(call.file ? { file: call.file } : {}),
      profiles: activeProfiles()
    });
    return res;
  });

  return server;
}

