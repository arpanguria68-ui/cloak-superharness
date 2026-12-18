// SPDX-License-Identifier: AGPL-3.0-only
import express, { type Request, type Response } from "express";
import { mountAnthropic } from "./anthropic.js";
import { LoginThrottle } from "./auth.js";
import { SwaparangState, hmacKey } from "./cache.js";
import { columnTotals } from "./column-totals.js";
import { noteOpenLabels } from "./open-labels.js";
import { SwaparangEngine } from "./engine.js";
import { decodeText } from "./decoder.js";
import { visualsNotice, checkReply, checkSummary, holdsVisuals, inventedNote, knownValues, type ReplyCheck } from "./reply-check.js";
import { encodeText } from "./encoder.js";
import { ingestAnyInput, serializeToCsv, WorkbookError } from "./formats.js";
import { tooMuchText } from "./limits.js";
import { GatewayStore, type Connection, type InternalKey } from "./gateway-store.js";
import { callContext, finishCall, markFirstToken, startCall, type GatewayCall } from "./gateway-traffic.js";
import { isHarnessNote, newestTypedUserIndex } from "./harness-notes.js";
import { systemNoteFromEnv, withSystemNote } from "./system-note.js";
import { applyModelGuards, guardRequestPaced, guardResponse, type GuardReport, type GuardRule } from "./guardrails.js";
import type { InjectionClassifier } from "./guard-model.js";
import type { TextModelSeeder } from "./text-model.js";
import { resolveLlmBaseUrl } from "./providers.js";
import { matchModel, postWithModel, upstreamModels } from "./model-names.js";
import { mapJsonStrings, mapJsonStringsAsync } from "./path-names.js";
import { tableRowLimit } from "./text-tables.js";
import { encodeRepeated } from "./masked-texts.js";
import { loopStopText, watchLoops } from "./loop-guard.js";
import { fixCommand } from "./command-fix.js";
import type { SheetTable } from "./types.js";
import { cloakImage, DocumentBlockedError, parseImageDataUrl, UNCHECKABLE_IMAGE, UNCHECKABLE_MEDIA, type OcrClient } from "./image-cloak.js";
import { textOnlyNote, type DocumentGate } from "./documents.js";
import { isPdf, PdfError, pdfText } from "./pdf.js";
import { isWord, wordText } from "./word.js";
import { addFile, addText, emptyMix } from "./content-profile.js";
import type { OwnerGate } from "./owner-gate.js";
import { runFor } from "./fair-turn.js";

/**
 * OpenAI-compatible gateway. Apps point their base URL at /v1 (or /openai/v1) and use an internal
 * key; every message, tool argument and attached spreadsheet is cloaked with the key owner's vault,
 * sent to the key's upstream connection with the real API key, and the reply is decoded back —
 * streamed replies included.
 */

export interface GatewayDeps {
  store: GatewayStore;
  /** vault salt the per-user gateway vaults are derived from */
  baseSalt: () => string;
  rulesFor: (userId: string) => GuardRule[];
  classify: InjectionClassifier;
  /** false when the key's owner was deleted */
  ownerExists: (userId: string) => boolean;
  onRequest?: (info: { keyId: string; owner: string; replaced: number; blocked?: string; ms: number; stream: boolean }) => void;
  /** shared per-owner vaults (so the gateway and remote MCP use the same fakes); default: in-memory here */
  vaultFor?: (owner: string) => SwaparangState;
  /** optional custom model for personal data in typed text (adds to the rules, never removes) */
  textModel?: TextModelSeeder;
  /** what a wrong-key answer tells the caller to do (default: the web app's Gateway card) */
  keyHelp?: string;
  /**
   * Let a caller with a valid key ask (header x-swaparang-show-sent: 1) to get back, in a non-streamed
   * reply's `swaparang.sent`, the newest message as the provider received it: stand-ins, not real values.
   */
  showSent?: boolean;
  /** one record per chat/messages call when it finishes (stand-in text only), for the traffic view */
  onCall?: (call: GatewayCall) => void;
  /** a person's monthly allowance across their keys: calls left (Infinity = no limit) and the limit */
  ownerAllowance?: (owner: string) => { left: number; limit: number };
  /** at most this many requests per person being checked at once; more wait (fair share of the models) */
  ownerGate?: OwnerGate;
  /** the gateway's system prompt for forwarded requests (system-note.ts); undefined = from
   *  SWAPARANG_SYSTEM_PROMPT (on by default), null = none */
  systemNote?: string | null;
  /** OCR sidecar (image-cloak.ts): inline images a key allows are cloaked instead of passed through */
  ocr?: OcrClient;
  /** what kind of document each image is, and the policy for it (documents.ts) */
  documents?: DocumentGate;
}

/** An inline image in the request, to be read and painted over */
export interface ImageSlot {
  data: Buffer;
  set: (png: Buffer) => void;
  /** replace the image with text (the document policy allows only its text) */
  toText: (text: string) => void;
}

type ContentPart = {
  type?: string;
  text?: string;
  file?: { filename?: string; file_data?: string; file_id?: string };
  [k: string]: unknown;
};
type ToolCall = { id?: string; type?: string; index?: number; function?: { name?: string; arguments?: string } };
type ChatMessage = { role?: string; content?: string | ContentPart[] | null; tool_calls?: ToolCall[]; [k: string]: unknown };

const MAX_MESSAGES = 1000;
/** Where a thinking model's reasoning travels: decoded for the person, and masked again when the app sends it back */
const REASONING_FIELDS = ["reasoning_content", "reasoning", "reasoning_text"] as const;
const FILE_ROW_CAP = 2000;
const FILE_CHAR_CAP = 400_000;
const TABLE_EXT = /\.(xlsx|xlsm|csv|tsv|json|jsonl|ndjson|xml|sql)$/i;
const TEXT_EXT = /\.(txt|md|markdown|log)$/i;

export { toDockerHost } from "./upstream-fetch.js";

class GatewayError extends Error {
  constructor(public status: number, message: string, public type = "invalid_request_error", public code?: string) {
    super(message);
  }
}

/** A message's text parts */
function textsOf(m: ChatMessage): string[] {
  const c = m?.content;
  return typeof c === "string" ? [c] : Array.isArray(c) ? c.map((p) => (typeof p?.text === "string" ? p.text : "")).filter(Boolean) : [];
}

/** The person's newest message, not a harness note (see harness-notes.ts) */
function newestUserIndex(messages: ChatMessage[]): number {
  return newestTypedUserIndex(messages, (m) => m?.role, textsOf);
}

/** The person's newest message's text (after cloaking: what the provider receives) */
function lastUserText(messages: ChatMessage[]): string {
  const i = newestUserIndex(messages);
  return i < 0 ? "" : textsOf(messages[i]).join("\n");
}

function sendError(res: Response, err: GatewayError) {
  const ctx = res.req ? callContext(res.req) : undefined;
  if (ctx) ctx.error = err.message;
  res.status(err.status).json({ error: { message: err.message, type: err.type, code: err.code ?? null, param: null } });
}

/** One place a piece of text lives in the request, so it can be guarded, cloaked and written back */
interface Slot {
  role: string;
  /** "query" = the newest user message; "data" = history, tool output, attached text */
  scope: "query" | "data" | "trusted";
  /** a JSON text (tool-call arguments): cloaked string by string, so it stays valid JSON */
  json?: boolean;
  /** typed by the person (a user message's text), not a system prompt, tool output or attachment */
  typed?: boolean;
  get: () => string;
  set: (v: string) => void;
}

interface AttachedTable {
  filename: string;
  table: SheetTable;
  /** writes the cloaked rendering back into the message */
  set: (v: string) => void;
}

function decodeDataUrl(data: string): Buffer {
  const m = /^data:[^;,]*(?:;[^,]*)?,(.*)$/s.exec(data);
  const b64 = m ? m[1] : data;
  return Buffer.from(b64, "base64");
}

/** Walk the messages: text slots in place, file parts expanded, images refused unless allowed */
async function collect(messages: ChatMessage[], key: InternalKey, deps: { ocr?: OcrClient; documents?: DocumentGate }): Promise<{ slots: Slot[]; files: AttachedTable[]; images: ImageSlot[]; fileNames: string[]; visuals: boolean }> {
  let visuals = false;
  const slots: Slot[] = [];
  const fileNames: string[] = [];
  const images: ImageSlot[] = [];
  const files: AttachedTable[] = [];
  messages.forEach((m, i) => {
    if (!m || typeof m !== "object") throw new GatewayError(400, `messages[${i}] must be an object.`);
  });
  const lastUser = newestUserIndex(messages);

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const role = String(m.role ?? "");
    const scope: Slot["scope"] = role === "user" ? (i === lastUser ? "query" : "data") : role === "tool" || role === "function" ? "data" : "trusted";
    // a harness note in a user message is not typed by the person: the local models skip it
    const typed = (t: string) => role === "user" && !isHarnessNote(t);
    if (typeof m.content === "string") {
      slots.push({ role, scope, typed: typed(m.content), get: () => m.content as string, set: (v) => (m.content = v) });
    } else if (Array.isArray(m.content)) {
      for (let p = 0; p < m.content.length; p++) {
        const part = m.content[p];
        const t = part?.type;
        if (t === "text" || t === "input_text") {
          slots.push({ role, scope, typed: typed(String(part.text ?? "")), get: () => String(part.text ?? ""), set: (v) => (part.text = v) });
        } else if (t === "file") {
          const f = part.file ?? {};
          if (!f.file_data) throw new GatewayError(400, "Attach files inline (file_data). Uploaded file ids can't be checked for personal data.", "invalid_request_error", "file_id_unsupported");
          const filename = String(f.filename || "attachment.csv");
          fileNames.push(filename);
          const buf = decodeDataUrl(f.file_data);
          const mime = /^data:([^;,]+)/.exec(f.file_data)?.[1];
          const word = isWord(f.filename, mime);
          if (word || isPdf(buf, f.filename, mime)) {
            const pdf = await (word ? wordText(buf, String(f.filename ?? ""), deps) : pdfText(buf, String(f.filename ?? ""), { ...deps, allowScans: key.allowImages })).catch((e) => {
              throw e instanceof PdfError ? new GatewayError(e.status, e.message, "invalid_request_error", e.code) : e;
            });
            if (i === lastUser && pdf.visuals) visuals = true;
            const holder: ContentPart = { type: "text", text: pdf.text };
            m.content[p] = holder;
            slots.push({ role, scope: "data", get: () => String(holder.text ?? ""), set: (v) => (holder.text = v) });
            continue;
          }
          // said once, with the message that brings the file
          if (i === lastUser && /\.xls[xm]$/i.test(filename) && holdsVisuals(buf)) visuals = true;
          const parts = m.content;
          if (TABLE_EXT.test(filename)) {
            const tables = await ingestAnyInput(/\.xls[xm]$/i.test(filename) ? buf : buf.toString("utf8"), filename).catch((e) => {
              throw e instanceof WorkbookError ? new GatewayError(400, e.message, "invalid_request_error", "file_unreadable") : e;
            });
            // Every sheet becomes its own text part in place of the file part
            const holders: ContentPart[] = tables.map(() => ({ type: "text", text: "" }));
            parts.splice(p, 1, ...holders);
            p += holders.length - 1;
            tables.forEach((table, k) => files.push({ filename, table, set: (v) => (holders[k].text = v) }));
          } else if (TEXT_EXT.test(filename)) {
            const holder: ContentPart = { type: "text", text: `[Attached file: ${filename}]\n${buf.toString("utf8")}` };
            parts[p] = holder;
            slots.push({ role, scope: "data", get: () => String(holder.text ?? ""), set: (v) => (holder.text = v) });
          } else {
            throw new GatewayError(415, `"${filename}": only spreadsheets and data files (.xlsx .csv .tsv .json .xml .sql), Word documents (.docx), PDFs and text files (.txt .md) can be attached through the gateway.`, "invalid_request_error", "unsupported_file_type");
          }
        } else if (t === "image_url" || t === "input_image") {
          if (!key.allowImages) throw new GatewayError(400, "This key doesn't accept images. An admin can create a key that allows them.", "invalid_request_error", "media_not_allowed");
          // an inline image (chat: image_url.url, responses: image_url string) is read and cloaked when
          // OCR is set up; a link is never opened here, so it never goes
          const holder = part as ContentPart & { image_url?: string | { url?: string } };
          const url = typeof holder.image_url === "string" ? holder.image_url : holder.image_url?.url;
          const img = url ? parseImageDataUrl(url) : null;
          if (!img) throw new GatewayError(400, UNCHECKABLE_IMAGE, "invalid_request_error", "media_not_checkable");
          images.push({
            data: img.data,
            set: (png) => {
              const u = `data:image/png;base64,${png.toString("base64")}`;
              if (typeof holder.image_url === "string") holder.image_url = u;
              else if (holder.image_url) holder.image_url.url = u;
            },
            toText: (text) => {
              // the picture goes: a fresh text part takes its place
              m.content = (m.content as ContentPart[]).map((x) => (x === part ? { type: t === "input_image" ? "input_text" : "text", text } : x));
            }
          });
        } else if (typeof t === "string" && /audio|video|image|media|file|document/i.test(t)) {
          throw new GatewayError(400, UNCHECKABLE_MEDIA, "invalid_request_error", "media_not_checkable");
        } else if (part && typeof part === "object") {
          // any other part (output_text, refusal, thinking): its words are checked like the rest
          const p2 = part as Record<string, unknown>;
          for (const f of ["text", "refusal", "thinking", "reasoning"]) if (typeof p2[f] === "string") slots.push({ role, scope, get: () => String(p2[f]), set: (v) => (p2[f] = v) });
        }
      }
    }
    // beside the content: the reply's reasoning, which apps send back with the next step, and a refusal
    const holders: Array<[Record<string, unknown>, readonly string[]]> = [[m, [...REASONING_FIELDS, "thinking", "refusal"]]];
    if (Array.isArray(m.reasoning_details)) for (const d of m.reasoning_details as unknown[]) if (d && typeof d === "object") holders.push([d as Record<string, unknown>, ["text", "summary"]]);
    for (const [holder, fields] of holders) for (const f of fields) if (typeof holder[f] === "string") slots.push({ role, scope, get: () => holder[f] as string, set: (v) => (holder[f] = v) });
    const calls = [...(m.tool_calls ?? []), ...(m.function_call ? [{ function: m.function_call as ToolCall["function"] }] : [])];
    for (const tc of calls) {
      if (tc?.function && typeof tc.function.arguments === "string") {
        const fn = tc.function;
        slots.push({ role, scope: "trusted", json: true, get: () => fn.arguments ?? "", set: (v) => (fn.arguments = v) });
      }
    }
  }
  return { slots, files, images, fileNames, visuals };
}

/** Render a cloaked sheet as CSV text the model can read */
function renderTable(filename: string, sheetName: string, headers: string[], shown: Array<Record<string, unknown>>, total: number): string {
  let csv = serializeToCsv(headers, shown as never);
  let note = shown.length < total ? ` (first ${shown.length} of ${total} rows)` : ` (${total} rows)`;
  if (csv.length > FILE_CHAR_CAP) {
    csv = csv.slice(0, FILE_CHAR_CAP);
    csv = csv.slice(0, csv.lastIndexOf("\n"));
    note = ` (truncated to ${FILE_CHAR_CAP} characters of ${total} rows)`;
  }
  return `[Attached file: ${filename}, sheet "${sheetName}"${note}]\n${csv}`;
}

/**
 * Streaming decode: a fake value can arrive split across chunks ("Ravi Ku" + "mar"). Hold back a
 * tail as long as the longest fake, never cut inside a word, a number or a fake, decode the rest.
 */
export class StreamDecoder {
  private pending = "";
  constructor(private state: SwaparangState, private holdback: number, private decode: (s: string) => string) {}

  push(chunk: string): string {
    this.pending += chunk;
    if (this.pending.length <= this.holdback) return "";
    let cut = this.pending.length - this.holdback;
    const ws = Math.max(this.pending.lastIndexOf(" ", cut), this.pending.lastIndexOf("\n", cut));
    if (ws > 0 && ws > cut - 200) cut = ws;
    const lower = this.pending.toLowerCase();
    const recs = this.state.vault.findCandidateFakesForText(this.pending);
    for (let moved = true; moved; ) {
      moved = false;
      for (const rec of recs) {
        const f = rec.fake?.toLowerCase();
        if (!f || f.length < 2) continue;
        for (let at = lower.indexOf(f); at !== -1 && at < cut; at = lower.indexOf(f, at + 1)) {
          if (at + f.length > cut) {
            cut = at;
            moved = true;
          }
        }
      }
      // half a number would be read as another number
      let back = cut;
      while (back > 0 && cut - back < 64 && /[\d.]/.test(this.pending[back] ?? "") && /[\d.]/.test(this.pending[back - 1])) back--;
      if (back < cut && cut - back < 64) {
        cut = back;
        moved = true;
      }
    }
    if (cut <= 0) return "";
    const out = this.pending.slice(0, cut);
    this.pending = this.pending.slice(cut);
    return this.decode(out);
  }

  flush(): string {
    const out = this.pending;
    this.pending = "";
    return out ? this.decode(out) : "";
  }
}

export function mountGateway(app: express.Express, deps: GatewayDeps) {
  const { store } = deps;
  const systemNote = deps.systemNote === undefined ? systemNoteFromEnv() : deps.systemNote ?? undefined;
  const tableRows = tableRowLimit();
  const vaults = new Map<string, SwaparangState>();
  const windows = new Map<string, number[]>();
  const authThrottle = new LoginThrottle();

  /** One vault per key owner: another user's fake values never decode in this user's replies */
  const vaultFor = deps.vaultFor ?? ((owner: string) => {
    let st = vaults.get(owner);
    if (!st) {
      st = new SwaparangState({ salt: hmacKey(deps.baseSalt(), `gateway:${owner}`) });
      vaults.set(owner, st);
    }
    return st;
  });

  // Record every chat / messages call once it finishes (worked, blocked, failed or refused)
  if (deps.onCall) {
    const CALL_PATH = /^\/(?:(openai|anthropic)\/)?v1\/(chat\/completions|messages)$/;
    app.use((req, res, next) => {
      const m = req.method === "POST" ? CALL_PATH.exec(req.path) : null;
      if (!m) return next();
      const ctx = startCall(req, m[2] === "messages" ? "anthropic" : "openai");
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        if (!res.writableFinished && !ctx.error) ctx.error = "The app closed the connection before the reply finished.";
        try {
          deps.onCall!(finishCall(ctx, req.path, res.statusCode));
        } catch {
          // recording must never break a request
        }
      };
      res.once("finish", finish);
      res.once("close", finish);
      next();
    });
  }

  const authenticate = (req: Request): { key: InternalKey; conn: Connection } => {
    const ip = req.ip ?? req.socket.remoteAddress ?? "?";
    const wait = authThrottle.lockedFor(`gw:${ip}`);
    if (wait > 0) throw new GatewayError(429, `Too many bad keys. Try again in ${wait} s.`, "rate_limit_error");
    const auth = String(req.headers.authorization ?? "");
    const presented = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : String(req.headers["x-api-key"] ?? "").trim();
    const key = presented ? store.verifyKey(presented) : undefined;
    if (!key || !deps.ownerExists(key.owner)) {
      authThrottle.fail(`gw:${ip}`);
      throw new GatewayError(401, `Invalid Swaparang gateway key. ${deps.keyHelp ?? "Create one on the Gateway card."}`, "authentication_error", "invalid_api_key");
    }
    authThrottle.succeed(`gw:${ip}`);
    const conn = store.getConnection(key.connectionId);
    if (!conn || !store.usableConnections(key.owner).some((c) => c.id === conn.id)) {
      throw new GatewayError(403, "This key's connection was removed. Create a new key.", "permission_error");
    }
    if (store.quotaLeft(key) <= 0) {
      throw new GatewayError(429, `Monthly quota of ${key.monthlyQuota} calls used for this key. It resets on the 1st; an admin can raise it.`, "insufficient_quota", "insufficient_quota");
    }
    const allowance = deps.ownerAllowance?.(key.owner);
    if (allowance && allowance.left <= 0) {
      throw new GatewayError(429, `Your monthly allowance of ${allowance.limit} calls is used. It resets on the 1st; ask the service's owner for more.`, "insufficient_quota", "insufficient_quota");
    }
    const now = Date.now();
    const recent = (windows.get(key.id) ?? []).filter((t) => t > now - 60_000);
    if (recent.length >= key.rateLimit) throw new GatewayError(429, `Rate limit: ${key.rateLimit} requests per minute for this key.`, "rate_limit_error");
    recent.push(now);
    windows.set(key.id, recent);
    if (windows.size > 5000) windows.clear();
    store.touchKey(key);
    const ctx = callContext(req);
    if (ctx) Object.assign(ctx, { keyId: key.id, keyName: key.name, owner: key.owner, connectionId: conn.id, connectionName: conn.name });
    return { key, conn };
  };

  const upstream = (conn: Connection) => {
    const base = conn.kind === "lmstudio" ? resolveLlmBaseUrl("lmstudio", conn.baseUrl || undefined) : conn.baseUrl.replace(/\/+$/, "");
    const apiKey = store.upstreamApiKey(conn) || (conn.kind === "lmstudio" ? "lm-studio" : "");
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    if (conn.kind === "anthropic" && apiKey) {
      headers["x-api-key"] = apiKey;
      headers["anthropic-version"] = "2023-06-01";
    }
    return { base, headers };
  };

  type RequestInfo = Parameters<NonNullable<GatewayDeps["onRequest"]>>[0];
  const report = (key: InternalKey, req: Request, info: RequestInfo) => {
    store.meter(key, "chat", info.replaced, Number(req.headers["content-length"]) || 0);
    const ctx = callContext(req);
    if (ctx) Object.assign(ctx, { replaced: info.replaced, stream: info.stream, ...(info.blocked ? { blockedBy: info.blocked } : {}) });
    deps.onRequest?.(info);
  };

  /** This key's usage and quota (not metered) */
  const usage = (req: Request, res: Response) => {
    try {
      // Same bad-key throttle as the metered endpoints (per real client IP)
      const ip = req.ip ?? req.socket.remoteAddress ?? "?";
      const wait = authThrottle.lockedFor(`gw:${ip}`);
      if (wait > 0) throw new GatewayError(429, `Too many bad keys. Try again in ${wait} s.`, "rate_limit_error");
      const auth = String(req.headers.authorization ?? "");
      const presented = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : String(req.headers["x-api-key"] ?? "").trim();
      const key = presented ? store.verifyKey(presented) : undefined;
      if (!key || !deps.ownerExists(key.owner)) {
        authThrottle.fail(`gw:${ip}`);
        throw new GatewayError(401, "Invalid Swaparang gateway key.", "authentication_error", "invalid_api_key");
      }
      authThrottle.succeed(`gw:${ip}`);
      const left = store.quotaLeft(key);
      res.json({ key: { id: key.id, name: key.name, prefix: key.prefix }, month: new Date().toISOString().slice(0, 7), usage: store.usageOf(key), monthlyQuota: key.monthlyQuota ?? 0, remaining: Number.isFinite(left) ? left : null, rateLimitPerMinute: key.rateLimit });
    } catch (err) {
      sendError(res, err instanceof GatewayError ? err : new GatewayError(500, (err as Error).message, "server_error"));
    }
  };

  const listModels = async (req: Request, res: Response) => {
    try {
      const { conn } = authenticate(req);
      const { base, headers } = upstream(conn);
      const ids = await upstreamModels(base, headers);
      // apps often take the first one: the configured model, by the id the service knows it by
      const first = matchModel(conn.defaultModel, ids) ?? conn.defaultModel;
      if (first && !ids.includes(first)) ids.unshift(first);
      else if (first !== conn.defaultModel) ids.unshift(...ids.splice(ids.indexOf(first), 1));
      // Anthropic SDKs / Claude Code ask with an anthropic-version header and expect Anthropic's shape
      if (req.headers["anthropic-version"]) {
        res.json({ data: ids.map((id) => ({ type: "model", id, display_name: id, created_at: "1970-01-01T00:00:00Z" })), has_more: false, first_id: ids[0] ?? null, last_id: ids[ids.length - 1] ?? null });
        return;
      }
      res.json({ object: "list", data: ids.map((id) => ({ id, object: "model", created: 0, owned_by: conn.name })) });
    } catch (err) {
      sendError(res, err instanceof GatewayError ? err : new GatewayError(500, (err as Error).message, "server_error"));
    }
  };

  const chat = async (req: Request, res: Response) => {
    const started = Date.now();
    try {
      const { key, conn } = authenticate(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const messages = body.messages as ChatMessage[];
      if (!Array.isArray(messages) || messages.length === 0) throw new GatewayError(400, "messages must be a non-empty array.");
      if (messages.length > MAX_MESSAGES) throw new GatewayError(400, `At most ${MAX_MESSAGES} messages.`);
      // an agent stuck on one failing command: end the turn here, without calling the AI service
      const loops = watchLoops(messages);
      if (loops.stop) {
        const text = loopStopText(loops.stop);
        const model = typeof body.model === "string" ? body.model : "swaparang";
        const call = callContext(req);
        if (call) {
          call.model = model;
          call.stream = body.stream === true;
          call.reply = text;
        }
        const base = { id: `chatcmpl-${crypto.randomUUID()}`, created: Math.floor(Date.now() / 1000), model };
        if (body.stream === true) {
          res.setHeader("content-type", "text/event-stream; charset=utf-8");
          res.setHeader("cache-control", "no-cache");
          const chunk = (delta: unknown, finish_reason: string | null) =>
            res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
          chunk({ role: "assistant", content: text }, null);
          chunk({}, "stop");
          res.end("data: [DONE]\n\n");
        } else res.json({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } });
        report(key, req, { keyId: key.id, owner: key.owner, replaced: 0, ms: Date.now() - started, stream: body.stream === true });
        return;
      }
      // fair share: wait for a turn among this person's requests being checked (released on forward or on error)
      let leave: () => void = () => {};
      if (deps.ownerGate) {
        try {
          leave = await deps.ownerGate.enter(key.owner);
        } catch (e) {
          throw new GatewayError(429, (e as Error).message, "rate_limit_error");
        }
        res.once("close", leave);
      }
      const state = vaultFor(key.owner);
      const rules = deps.rulesFor(key.owner);

      // 1. Find every piece of text and attached sheet
      const { slots, files, images, fileNames, visuals } = await runFor(key.owner, () => collect(messages, key, deps));
      const tooMuch = tooMuchText(slots.reduce((n, s) => n + s.get().length, 0));
      if (tooMuch) throw new GatewayError(413, tooMuch, "invalid_request_error", "text_too_long");
      // what this request holds (counts only, for the dashboard): text kinds, images, files
      const mix = emptyMix();
      for (const sl of slots) addText(mix, sl.get());
      for (const n of fileNames) addFile(mix, n);
      mix.images = images.length;
      const stages: { modelsMs?: number; imagesMs?: number } = {};
      const rec0 = callContext(req);
      if (rec0) {
        rec0.content = mix;
        rec0.stages = stages;
      }

      // 2. Guardrails before anything is cloaked or sent: newest user message as the query,
      //    history / tool output / attached text and sheet cells as data
      const querySlots = slots.filter((s) => s.scope === "query");
      const dataSlots = slots.filter((s) => s.scope === "data");
      const queryText = querySlots.map((s) => s.get()).join("\n");
      const convo: SheetTable = { sheetName: "conversation", headers: ["content"], rows: dataSlots.map((s) => ({ content: s.get() })) };
      const pre = await applyModelGuards(await guardRequestPaced(queryText, [convo, ...files.map((f) => f.table)], rules), rules, { classify: deps.classify });
      if (pre.report.blocked) {
        const rule = rules.find((r) => r.name === pre.report.blockedBy);
        report(key, req, { keyId: key.id, owner: key.owner, replaced: 0, blocked: pre.report.blockedBy, ms: Date.now() - started, stream: !!body.stream });
        throw new GatewayError(422, `Blocked by guardrail "${pre.report.blockedBy}"${rule?.message ? `: ${rule.message}` : ""}`, "guardrail_blocked", "guardrail_blocked");
      }
      if (pre.query !== queryText && querySlots.length > 0) {
        querySlots[0].set(pre.query);
        for (const s of querySlots.slice(1)) s.set("");
      }
      pre.tables[0].rows.forEach((r, i) => {
        if (r.content !== dataSlots[i].get()) dataSlots[i].set(String(r.content ?? ""));
      });

      // what the person sent, before cloaking: a number in the reply that isn't here or in the vault was made up
      const known = knownValues([...slots.map((s) => s.get()), ...files.map((f) => JSON.stringify(f.table.rows))].join("\n"));

      // 3. Cloak: every text slot (system prompts and earlier replies too), then attached sheets.
      //    A custom text model, if set up, first adds what the rules can't see (seeded in the vault)
      let replaced = 0;
      const textModel = deps.textModel;
      if (textModel) {
        const t0 = Date.now();
        try {
          replaced += (await runFor(key.owner, () => textModel(slots.map((s) => ({ text: s.get(), typed: !!s.typed })), state))).added;
        } catch (e) {
          throw new GatewayError(503, (e as Error).message, "text_model_unavailable", "text_model_unavailable");
        } finally {
          stages.modelsMs = Date.now() - t0;
        }
      }
      //    Twice: a value recognised only in a later message is then hidden in the earlier ones too. The
      //    second time does only the texts that such a value could be in.
      const seeded = replaced;
      const texts = slots.map((s) => s.get());
      for (const again of [false, true]) {
        replaced = seeded;
        for (const [i, s] of slots.entries()) {
          const text = texts[i];
          if (!text.trim()) continue;
          if (s.json) {
            s.set(
              await mapJsonStringsAsync(text, async (v) => {
                const enc = await encodeRepeated(v, state);
                replaced += enc.matchCount;
                return enc.cloaked;
              })
            );
            continue;
          }
          const enc = await encodeRepeated(text, state, { maxRows: s.role === "tool" || s.role === "function" ? tableRows : undefined });
          replaced += enc.matchCount;
          s.set(enc.cloaked);
        }
        if (!again && slots.length < 2) break;
      }
      loops.addNotes();
      const ocr = deps.ocr;
      if (ocr && images.length) {
        const t0 = Date.now();
        for (const im of images) {
          let r;
          try {
            r = await runFor(key.owner, () => cloakImage(im.data, state, ocr, textModel, { documents: deps.documents }));
          } catch (e) {
            if (e instanceof DocumentBlockedError && e.decision.retry) throw new GatewayError(503, e.message, "document_check_unavailable", "document_check_unavailable");
            if (e instanceof DocumentBlockedError) {
              (mix.documents ??= []).push({ type: e.decision.document.type, action: "block", confidence: e.decision.document.confidence });
              throw new GatewayError(422, e.message, "invalid_request_error", "document_blocked");
            }
            throw new GatewayError(503, `Couldn't check an image for personal data, so the request wasn't sent: ${(e as Error).message}`, "ocr_unavailable", "ocr_unavailable");
          }
          if (r.cached) mix.imagesCached++;
          replaced += r.replaced;
          if (r.document) (mix.documents ??= []).push({ type: r.document.document.type, action: r.document.action, confidence: r.document.document.confidence });
          if (r.textOnly && r.document) im.toText(textOnlyNote(r.document.document, r.text));
          else if (r.replaced) im.set(r.image);
        }
        stages.imagesMs = Date.now() - t0;
      }
      const engine = new SwaparangEngine(state);
      noteOpenLabels(state.vault, files.map((_, i) => pre.tables[i + 1]));
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        const out = await engine.cloakTable(pre.tables[i + 1], { show: { rows: FILE_ROW_CAP, chars: FILE_CHAR_CAP } });
        const name = (await encodeText(f.filename, state)).cloaked;
        const cloakedCols = out.columns.filter((c) => c.action !== "ignore" && c.handling !== "passthrough").length;
        replaced += cloakedCols * out.cloakedRows.length;
        const totals = columnTotals(f.table.sheetName, out.columns, out.cloakedRows);
        // a sum is in no cell: without this the reply check could take a long one for a made-up phone number
        for (const m of totals.matchAll(/\b(?:sum|average) (-?[\d.]+)/g)) for (const v of knownValues(m[1])) known.add(v);
        f.set(renderTable(name, f.table.sheetName, out.columns.map((c) => c.name), out.cloakedRows.slice(0, out.shownRows), f.table.rows.length) + totals);
      }

      leave();
      // 4. Forward with the real key
      const { base, headers } = upstream(conn);
      const requested = typeof body.model === "string" ? body.model.trim() : "";
      const model = !requested || requested === "default" ? conn.defaultModel || "local-model" : requested;
      // the gateway's system prompt goes in after cloaking: never checked, cloaked or traced as the person's text
      const outBody: Record<string, unknown> = { ...body, model, messages: withSystemNote(messages, systemNote) };
      delete outBody.user; // often an email address
      const stream = body.stream === true;
      const call = callContext(req);
      if (call) {
        call.model = model;
        call.stream = stream;
        call.sent = lastUserText(messages);
        call.replaced = replaced;
        call.forwardAt = Date.now();
      }
      const abort = new AbortController();
      res.on("close", () => {
        if (!res.writableFinished) abort.abort();
      });
      const timeout = setTimeout(() => abort.abort(), 10 * 60_000);
      let up: globalThis.Response;
      let hint: string | undefined;
      try {
        const r = await postWithModel(conn.id, `${base}/chat/completions`, base, headers, outBody, abort.signal);
        ({ up, hint } = r);
        if (call) call.model = r.model;
      } catch (err) {
        clearTimeout(timeout);
        throw new GatewayError(502, `Couldn't reach ${conn.name}: ${(err as Error).message}`, "upstream_error");
      }
      if (call) call.providerDoneAt = Date.now();
      if (!up.ok) {
        clearTimeout(timeout);
        const txt = await up.text().catch(() => "");
        let msg = txt.slice(0, 500);
        try {
          const j = JSON.parse(txt) as { error?: { message?: string } | string };
          msg = typeof j.error === "string" ? j.error : j.error?.message ?? msg;
        } catch {
          // not JSON
        }
        throw new GatewayError(up.status >= 500 ? 502 : up.status, `${conn.name}: ${hint ? `${hint} (${msg.trim()})` : msg}`, "upstream_error");
      }

      // the request as sent settles a lone first name or surname the reply uses ("Hi Nikhil,")
      const sentText = slots.map((s) => s.get()).join("\n");
      const decodeOut = (s: string) => decodeText(s, state, { context: sentText }).restored;
      // decode, then check: stand-ins left over are put back, made-up personal numbers are noted
      const checks: ReplyCheck[] = [];
      const decodeChecked = (s: string) => {
        const r = checkReply(decodeOut(s), state, known);
        checks.push(r.check);
        return r.text;
      };
      const invented = () => {
        const all = new Map<string, { value: string; concept: string }>();
        for (const c of checks) for (const x of c.invented) all.set(x.value, x);
        return { fixed: checks.reduce((n, c) => n + c.fixed, 0), invented: [...all.values()] };
      };
      res.setHeader("x-swaparang-values-replaced", String(replaced));
      res.setHeader("x-cloak-values-replaced", String(replaced)); // the old name, for apps that read it

      if (visuals) res.setHeader("x-swaparang-notice", "charts-images-not-handled");

      if (!stream) {
        clearTimeout(timeout);
        const json = (await up.json()) as { choices?: Array<{ message?: ChatMessage }>; usage?: { prompt_tokens?: number; completion_tokens?: number } };
        if (call) {
          call.providerDoneAt = Date.now();
          const c0 = json.choices?.[0]?.message?.content;
          call.reply = typeof c0 === "string" ? c0 : undefined;
          call.inputTokens = json.usage?.prompt_tokens;
          call.outputTokens = json.usage?.completion_tokens;
        }
        for (const ch of json.choices ?? []) {
          const msg = ch.message;
          if (!msg) continue;
          if (typeof msg.content === "string") {
            const before = checks.length;
            const text = guardResponse(decodeChecked(msg.content), rules).text;
            msg.content = text + inventedNote({ fixed: 0, invented: checks.slice(before).flatMap((c) => c.invented) }) + (visuals ? visualsNotice(text) : "");
          }
          // Thinking models return their reasoning separately; it carries fake values too
          for (const f of REASONING_FIELDS) if (typeof msg[f] === "string") msg[f] = decodeOut(msg[f] as string);
          for (const tc of msg.tool_calls ?? []) if (tc.function?.arguments) tc.function.arguments = fixCommand(tc.function.name, mapJsonStrings(tc.function.arguments, decodeOut));
        }
        res.setHeader("x-swaparang-reply-check", checkSummary([invented()]));
        report(key, req, { keyId: key.id, owner: key.owner, replaced, ms: Date.now() - started, stream });
        if (deps.showSent && (req.get("x-swaparang-show-sent") ?? req.get("x-cloak-show-sent")) === "1") {
          // messages now hold what was forwarded (cloaked); the newest user message, as sent
          (json as Record<string, unknown>).swaparang = { sent: lastUserText(messages), replaced, model };
        }
        res.json(json);
        return;
      }

      // 5. Streaming: decode as it arrives, holding back a tail that might be half a fake value
      res.setHeader("content-type", "text/event-stream; charset=utf-8");
      res.setHeader("cache-control", "no-cache");
      res.setHeader("connection", "keep-alive");
      res.flushHeaders?.();
      const longest = state.vault.allFakesLongestFirst()[0]?.fake.length ?? 0;
      const holdback = Math.min(longest, 160) + 8;
      const decoders = new Map<number, StreamDecoder>();
      const toolBuf = new Map<number, Map<number, ToolCall>>();
      let opening = ""; // how the reply starts: JSON gets no added line
      let withheld = false;
      const segmentWith = (decode: (s: string) => string) => (s: string) => {
        const g = guardResponse(decode(s), rules);
        if (g.report.blocked) withheld = true;
        return g.text;
      };
      const segment = segmentWith(decodeChecked);
      const reasoning = segmentWith(decodeOut); // thinking isn't the answer: no note for it
      const decoderFor = (i: number) => {
        let d = decoders.get(i);
        if (!d) decoders.set(i, (d = new StreamDecoder(state, holdback, i < 1_000_000 ? segment : reasoning)));
        return d;
      };
      let template: Record<string, unknown> | undefined;
      const write = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      // the reasoning is over: its held-back end goes out before the answer starts
      const endReasoning = (index: number) => {
        REASONING_FIELDS.forEach((f, n) => {
          const tail = decoders.get(1_000_000 + index * 10 + n)?.flush();
          if (tail) write({ ...template, choices: [{ index, delta: { [f]: tail }, finish_reason: null }] });
        });
      };
      const flushAll = () => {
        if (!template) return;
        for (const index of new Set([...decoders.keys()].filter((k) => k >= 1_000_000).map((k) => Math.floor((k - 1_000_000) / 10)))) endReasoning(index);
        const choices = [...decoders.entries()]
          .filter(([index]) => index < 1_000_000)
          .map(([index, d]) => ({ index, delta: { content: d.flush() }, finish_reason: null }))
          .filter((c) => c.delta.content);
        if (choices.length) write({ ...template, choices });
      };

      type Chunk = { choices?: Array<{ index?: number; delta?: { content?: string | null; tool_calls?: ToolCall[]; [k: string]: unknown }; finish_reason?: string | null }> };
      const handle = (chunk: Chunk & Record<string, unknown>) => {
        template ??= { id: chunk.id, object: chunk.object ?? "chat.completion.chunk", created: chunk.created, model: chunk.model };
        const choices = chunk.choices ?? [];
        if (choices.some((c) => c.delta?.content || c.delta?.tool_calls?.length || REASONING_FIELDS.some((f) => c.delta?.[f]))) markFirstToken(call);
        if (call) {
          const raw = choices.find((c) => (c.index ?? 0) === 0)?.delta?.content;
          if (typeof raw === "string" && (call.reply?.length ?? 0) < 4000) call.reply = (call.reply ?? "") + raw;
          const u = chunk.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined;
          if (u) {
            call.inputTokens = u.prompt_tokens;
            call.outputTokens = u.completion_tokens;
          }
        }
        for (const ch of choices) {
          const idx = ch.index ?? 0;
          const delta = ch.delta ?? {};
          if ((delta.content || delta.tool_calls?.length || ch.finish_reason) && !REASONING_FIELDS.some((f) => delta[f])) endReasoning(idx);
          const d = decoderFor(idx);
          let content = typeof delta.content === "string" ? d.push(delta.content) : "";
          for (const f of REASONING_FIELDS) {
            if (typeof delta[f] !== "string") continue;
            const rd = decoderFor(1_000_000 + idx * 10 + REASONING_FIELDS.indexOf(f));
            delta[f] = ch.finish_reason ? rd.push(delta[f] as string) + rd.flush() : rd.push(delta[f] as string);
          }
          if (delta.tool_calls) {
            const calls = toolBuf.get(idx) ?? new Map<number, ToolCall>();
            toolBuf.set(idx, calls);
            for (const tc of delta.tool_calls) {
              const n = tc.index ?? 0;
              const cur = calls.get(n) ?? { index: n, id: tc.id, type: tc.type ?? "function", function: { name: "", arguments: "" } };
              if (tc.id) cur.id = tc.id;
              if (tc.function?.name) cur.function!.name = tc.function.name;
              if (tc.function?.arguments) cur.function!.arguments += tc.function.arguments;
              calls.set(n, cur);
            }
            delete delta.tool_calls;
          }
          if (ch.finish_reason) content += d.flush();
          if (idx === 0 && opening.length < 20) opening = (opening + content).trimStart().slice(0, 20);
          if (ch.finish_reason) {
            if (idx === 0) content += inventedNote(invented()) + (visuals ? visualsNotice(opening) : "");
            const calls = toolBuf.get(idx);
            if (calls?.size) {
              delta.tool_calls = [...calls.values()].map((tc) => ({ ...tc, function: { name: tc.function?.name, arguments: fixCommand(tc.function?.name, mapJsonStrings(tc.function?.arguments ?? "", decodeOut)) } }));
              toolBuf.delete(idx);
            }
          }
          if (typeof delta.content === "string" || content) delta.content = content;
        }
        // Skip chunks left empty by the hold-back (keep role, finish and usage chunks)
        const meaningful =
          choices.length === 0 || choices.some((c) => c.finish_reason || c.delta?.content || c.delta?.tool_calls || c.delta?.role || REASONING_FIELDS.some((f) => c.delta?.[f]));
        if (meaningful) write(chunk);
      };

      const reader = up.body!.getReader();
      const utf8 = new TextDecoder();
      let buf = "";
      let done = false;
      try {
        while (!done && !withheld) {
          const r = await reader.read();
          if (r.done) break;
          buf += utf8.decode(r.value, { stream: true });
          let sep: number;
          while ((sep = buf.search(/\r?\n\r?\n/)) !== -1) {
            const event = buf.slice(0, sep);
            buf = buf.slice(sep).replace(/^\r?\n\r?\n/, "");
            const data = event
              .split(/\r?\n/)
              .filter((l) => l.startsWith("data:"))
              .map((l) => l.slice(5).trimStart())
              .join("\n");
            if (!data) continue;
            if (data === "[DONE]") {
              done = true;
              break;
            }
            try {
              handle(JSON.parse(data));
            } catch {
              // ignore keep-alives and malformed events
            }
            if (withheld) break;
          }
        }
      } finally {
        clearTimeout(timeout);
        if (call) call.providerDoneAt = Date.now();
        if (withheld) await reader.cancel().catch(() => undefined);
      }
      if (!withheld) flushAll();
      res.write("data: [DONE]\n\n");
      res.end();
      report(key, req, { keyId: key.id, owner: key.owner, replaced, ms: Date.now() - started, stream });
    } catch (err) {
      const e = err instanceof GatewayError ? err : new GatewayError(500, (err as Error).message, "server_error");
      if (res.headersSent) {
        const ctx = callContext(req);
        if (ctx) ctx.error = e.message;
        res.write(`data: ${JSON.stringify({ error: { message: e.message, type: e.type } })}\n\n`);
        res.end();
      } else sendError(res, e);
    }
  };

  // Standard OpenAI base URL (http://host:8787/v1) plus an explicit alias. GET /v1 itself stays the UI page.
  for (const prefix of ["/v1", "/openai/v1"]) {
    app.get(`${prefix}/models`, listModels);
    app.post(`${prefix}/chat/completions`, chat);
    app.get(`${prefix}/usage`, usage);
  }

  // Anthropic Messages API (/v1/messages, /anthropic/v1/messages) on the same keys, vaults and metering
  mountAnthropic(app, {
    authenticate,
    report,
    upstream,
    vaultFor,
    rulesFor: deps.rulesFor,
    classify: deps.classify,
    textModel: deps.textModel,
    ocr: deps.ocr,
    documents: deps.documents,
    ownerGate: deps.ownerGate,
    systemNote,
    makeError: (status, message, type, code) => new GatewayError(status, message, type, code),
    StreamDecoder
  });
}
