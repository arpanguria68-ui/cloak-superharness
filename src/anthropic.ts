// SPDX-License-Identifier: AGPL-3.0-only
import { tableRowLimit } from "./text-tables.js";
import { encodeRepeated } from "./masked-texts.js";
import { loopStopText, watchLoops } from "./loop-guard.js";
import { fixCommand } from "./command-fix.js";
import crypto from "node:crypto";
import type { Express, Request, Response } from "express";
import type { SwaparangState } from "./cache.js";
import { decodeText } from "./decoder.js";
import { checkReply, checkSummary, inventedNote, knownValues, type ReplyCheck } from "./reply-check.js";
import { runFor } from "./fair-turn.js";
import { encodeText } from "./encoder.js";
import { tooMuchText } from "./limits.js";
import type { Connection, InternalKey } from "./gateway-store.js";
import { callContext, markFirstToken } from "./gateway-traffic.js";
import { addFile, addText, emptyMix } from "./content-profile.js";
import { isHarnessNote, newestTypedUserIndex } from "./harness-notes.js";
import { withAnthropicSystemNote } from "./system-note.js";
import { applyModelGuards, guardRequest, guardResponse, type GuardRule } from "./guardrails.js";
import type { InjectionClassifier } from "./guard-model.js";
import type { TextModelSeeder } from "./text-model.js";
import { postWithModel } from "./model-names.js";
import { fetchUpstream } from "./upstream-fetch.js";
import type { SheetTable } from "./types.js";
import { cloakImage, DocumentBlockedError, UNCHECKABLE_DOCUMENT, UNCHECKABLE_IMAGE, type OcrClient } from "./image-cloak.js";
import { textOnlyNote, type DocumentGate } from "./documents.js";
import { isPdf, PdfError, pdfText } from "./pdf.js";
import { isWord, wordText } from "./word.js";

/**
 * Anthropic Messages API (/v1/messages) through Swaparang, so Claude Code (ANTHROPIC_BASE_URL), the
 * Anthropic SDKs and any harness built on them can use Swaparang as their endpoint with a Swaparang key.
 *
 * Request: system prompt, text blocks, tool results and tool inputs are guarded and cloaked; signed
 * thinking blocks pass through untouched (changing them would break their signatures); images and
 * A PDF or Word document is replaced by its masked text (pdf.ts, word.ts).
 * Response: text is decoded as it streams (holding back half-received fakes); tool inputs are
 * buffered and decoded whole, so the harness runs its tools with real values.
 * Upstream: native passthrough for Anthropic connections; translated to and from Chat Completions
 * for every other connection (OpenAI, LM Studio, Ollama, custom), streaming and tools included.
 */

export interface MessagesError extends Error {
  status: number;
  type: string;
}

export interface AnthropicCtx {
  authenticate: (req: Request) => { key: InternalKey; conn: Connection };
  /** fair share of the checks per person (owner-gate.ts) */
  ownerGate?: import("./owner-gate.js").OwnerGate;
  report: (key: InternalKey, req: Request, info: { keyId: string; owner: string; replaced: number; blocked?: string; ms: number; stream: boolean }) => void;
  upstream: (conn: Connection) => { base: string; headers: Record<string, string> };
  vaultFor: (owner: string) => SwaparangState;
  rulesFor: (owner: string) => GuardRule[];
  classify: InjectionClassifier;
  /** optional custom model for personal data in typed text */
  textModel?: TextModelSeeder;
  /** OCR sidecar: base64 images a key allows are cloaked instead of passed through */
  ocr?: OcrClient;
  /** what kind of document each image is, and the policy for it (documents.ts) */
  documents?: DocumentGate;
  /** the gateway's system prompt for forwarded requests (system-note.ts) */
  systemNote?: string;
  /** gateway error class (status, message, type, code) */
  makeError: (status: number, message: string, type?: string, code?: string) => Error & { status: number };
  StreamDecoder: new (state: SwaparangState, holdback: number, decode: (s: string) => string) => { push(s: string): string; flush(): string };
}

type Block = {
  type?: string;
  text?: string;
  input?: unknown;
  content?: string | Block[];
  source?: { type?: string; media_type?: string; data?: string; content?: Block[] };
  id?: string;
  name?: string;
  tool_use_id?: string;
  [k: string]: unknown;
};
type AMessage = { role?: string; content?: string | Block[] };
/** typed: a user message's text (not the system prompt, tool output or a document) */
type Slot = { scope: "query" | "data" | "trusted"; typed?: boolean; /** a tool's result */ tool?: boolean; get: () => string; set: (v: string) => void };

const ANTHROPIC_ERROR: Record<number, string> = { 400: "invalid_request_error", 401: "authentication_error", 403: "permission_error", 404: "not_found_error", 413: "request_too_large", 415: "invalid_request_error", 422: "invalid_request_error", 429: "rate_limit_error" };

/** A message's text blocks */
function textsOf(m: unknown): string[] {
  const c = (m as { content?: unknown })?.content;
  if (typeof c === "string") return [c];
  return Array.isArray(c) ? c.map((b) => ((b as Block)?.type === "text" && typeof (b as Block).text === "string" ? (b as Block).text! : "")).filter(Boolean) : [];
}

/** The person's newest message, not a harness note (see harness-notes.ts) */
function newestUserIndex(messages: unknown[]): number {
  return newestTypedUserIndex(messages, (m) => (m as { role?: string })?.role, textsOf);
}

/** The person's newest message's text (after cloaking: what the provider receives) */
function lastUserText(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  const i = newestUserIndex(messages);
  return i < 0 ? "" : textsOf(messages[i]).join("\n");
}

function sendAnthropicError(res: Response, err: unknown) {
  const e = err as { status?: number; message?: string };
  const rec = res.req ? callContext(res.req) : undefined;
  if (rec) rec.error = e.message ?? "error";
  const status = typeof e.status === "number" ? e.status : 500;
  if (res.headersSent) {
    // mid-stream: report as an SSE error event
    res.write(`event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "api_error", message: e.message ?? "error" } })}\n\n`);
    res.end();
    return;
  }
  res.status(status).json({ type: "error", error: { type: ANTHROPIC_ERROR[status] ?? (status === 529 ? "overloaded_error" : "api_error"), message: e.message ?? "Internal error" } });
}

/** Every text the model will read, with where it sits; tool inputs collected separately (deep objects) */
function collectAnthropic(body: Record<string, unknown>, key: InternalKey, err: AnthropicCtx["makeError"]) {
  const slots: Slot[] = [];
  const toolInputs: Block[] = [];
  const images: Block[] = [];
  const pdfs: Array<{ block: Block; file: Buffer; name: string; word: boolean }> = [];
  const sys = body.system;
  if (typeof sys === "string") slots.push({ scope: "trusted", get: () => body.system as string, set: (v) => (body.system = v) });
  else if (Array.isArray(sys)) for (const b of sys as Block[]) if (b?.type === "text") slots.push({ scope: "trusted", get: () => String(b.text ?? ""), set: (v) => (b.text = v) });

  const msgs = body.messages as AMessage[];
  const lastUser = newestUserIndex(msgs);
  const media = (b: Block) => {
    if (!key.allowImages) throw err(400, "This key doesn't accept images. An admin can create a key that allows them.", "invalid_request_error", "media_not_allowed");
    // a link or a file ID is never opened here
    if ((b.source?.type !== "base64" || typeof b.source.data !== "string")) throw err(400, UNCHECKABLE_IMAGE, "invalid_request_error", "media_not_checkable");
  };
  const walkContent = (content: Block[], scope: Slot["scope"], typed = false, tool = false) => {
    for (const b of content) {
      if (!b || typeof b !== "object") continue;
      // a harness note (<system-reminder>…, "[model changed: …]") is not typed by the person
      if (b.type === "text") slots.push({ scope, tool, typed: typed && !isHarnessNote(String(b.text ?? "")), get: () => String(b.text ?? ""), set: (v) => (b.text = v) });
      else if (b.type === "tool_result") {
        if (typeof b.content === "string") slots.push({ scope: "data", tool: true, get: () => b.content as string, set: (v) => (b.content = v) });
        else if (Array.isArray(b.content)) walkContent(b.content, "data", false, true);
      } else if (b.type === "tool_use") toolInputs.push(b);
      else if (b.type === "document" && b.source?.type === "text" && typeof b.source.data === "string") {
        const src = b.source;
        slots.push({ scope: "data", get: () => src.data ?? "", set: (v) => (src.data = v) });
      } else if (b.type === "document" && b.source?.type === "content" && Array.isArray(b.source.content)) walkContent(b.source.content, "data");
      else if (b.type === "document") {
        const file = b.source?.type === "base64" && typeof b.source.data === "string" ? Buffer.from(b.source.data, "base64") : undefined;
        // a link or a file ID is never opened here
        const word = isWord("", b.source?.media_type);
        if (!file || !(word || isPdf(file, "", b.source?.media_type))) throw err(400, UNCHECKABLE_DOCUMENT, "invalid_request_error", "media_not_checkable");
        pdfs.push({ block: b, file, name: typeof b.title === "string" ? b.title : "", word });
        slots.push({ scope: "data", get: () => String(b.text ?? ""), set: (v) => (b.text = v) });
      } else if (b.type === "image") {
        media(b);
        images.push(b);
      }
      // what a document is called and is about can name someone too
      if (b.type === "document" && b.source?.type !== "base64") for (const f of ["title", "context"]) if (typeof b[f] === "string") slots.push({ scope: "data", get: () => String(b[f]), set: (v) => (b[f] = v) });
      // thinking / redacted_thinking / server tool blocks: passed through untouched
    }
  };
  msgs.forEach((m, i) => {
    if (!m || typeof m !== "object") throw err(400, `messages[${i}] must be an object.`);
    const scope: Slot["scope"] = m.role === "user" ? (i === lastUser ? "query" : "data") : "trusted";
    const typed = m.role === "user";
    if (typeof m.content === "string") slots.push({ scope, typed: typed && !isHarnessNote(m.content), get: () => m.content as string, set: (v) => (m.content = v) });
    else if (Array.isArray(m.content)) walkContent(m.content, scope, typed);
  });
  return { slots, toolInputs, images, pdfs };
}

async function mapStrings(v: unknown, fn: (s: string) => Promise<string> | string): Promise<unknown> {
  if (typeof v === "string") return fn(v);
  if (Array.isArray(v)) return Promise.all(v.map((x) => mapStrings(x, fn)));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = await mapStrings(x, fn);
    return out;
  }
  return v;
}

function decodeDeep(v: unknown, decode: (s: string) => string): unknown {
  if (typeof v === "string") return decode(v);
  if (Array.isArray(v)) return v.map((x) => decodeDeep(x, decode));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decodeDeep(x, decode)]));
  return v;
}

/** Decode a complete JSON text (tool input) structurally, so a restored value can't break the JSON */
function decodeJsonText(json: string, decode: (s: string) => string): string {
  if (!json.trim()) return json;
  try {
    return JSON.stringify(decodeDeep(JSON.parse(json), decode));
  } catch {
    return decode(json);
  }
}

// ---------------------------------------------------------------- translation to / from Chat Completions

type OAIMessage = { role: string; content?: string | Array<Record<string, unknown>> | null; tool_calls?: Array<Record<string, unknown>>; tool_call_id?: string };

function textOf(content: string | Block[] | undefined): string {
  if (typeof content === "string") return content;
  return (content ?? []).filter((b) => b?.type === "text").map((b) => String(b.text ?? "")).join("\n");
}

export function toChatCompletions(body: Record<string, unknown>, model: string): Record<string, unknown> {
  const messages: OAIMessage[] = [];
  const sys = typeof body.system === "string" ? body.system : textOf(body.system as Block[]);
  if (sys) messages.push({ role: "system", content: sys });
  for (const m of body.messages as AMessage[]) {
    if (typeof m.content === "string") {
      messages.push({ role: m.role === "assistant" ? "assistant" : "user", content: m.content });
      continue;
    }
    const blocks = m.content ?? [];
    if (m.role === "assistant") {
      const text = blocks.filter((b) => b.type === "text").map((b) => String(b.text ?? "")).join("");
      const calls = blocks.filter((b) => b.type === "tool_use").map((b) => ({ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }));
      messages.push({ role: "assistant", content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
    } else {
      // tool results become "tool" messages, in order; remaining text / images form one user message
      for (const b of blocks.filter((x) => x.type === "tool_result")) {
        const content = typeof b.content === "string" ? b.content : textOf(b.content as Block[]);
        messages.push({ role: "tool", tool_call_id: String(b.tool_use_id ?? ""), content: b.is_error ? `Error: ${content}` : content });
      }
      const parts: Array<Record<string, unknown>> = [];
      for (const b of blocks) {
        if (b.type === "text") parts.push({ type: "text", text: b.text ?? "" });
        else if (b.type === "image" && b.source?.type === "base64") parts.push({ type: "image_url", image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` } });
        else if (b.type === "document" && b.source?.type === "text") parts.push({ type: "text", text: b.source.data ?? "" });
      }
      if (parts.length) messages.push({ role: "user", content: parts.every((p) => p.type === "text") ? parts.map((p) => p.text).join("\n") : parts });
    }
  }
  const out: Record<string, unknown> = { model, messages, max_tokens: body.max_tokens ?? 1024 };
  for (const k of ["temperature", "top_p"] as const) if (body[k] !== undefined) out[k] = body[k];
  if (Array.isArray(body.stop_sequences)) out.stop = body.stop_sequences;
  if (Array.isArray(body.tools) && body.tools.length) {
    out.tools = (body.tools as Array<Record<string, unknown>>)
      .filter((t) => t.input_schema)
      .map((t) => ({ type: "function", function: { name: t.name, description: t.description ?? "", parameters: t.input_schema } }));
    const tc = body.tool_choice as { type?: string; name?: string } | undefined;
    if (tc?.type === "any") out.tool_choice = "required";
    else if (tc?.type === "tool" && tc.name) out.tool_choice = { type: "function", function: { name: tc.name } };
    else if (tc?.type === "none") out.tool_choice = "none";
  }
  if (body.stream === true) {
    out.stream = true;
    out.stream_options = { include_usage: true };
  }
  return out;
}

const STOP: Record<string, string> = { stop: "end_turn", length: "max_tokens", tool_calls: "tool_use", function_call: "tool_use", content_filter: "refusal" };
const msgId = () => `msg_swaparang_${crypto.randomBytes(12).toString("hex")}`;

export function fromChatCompletion(json: Record<string, unknown>, model: string): Record<string, unknown> {
  const choice = (json.choices as Array<{ message?: OAIMessage; finish_reason?: string }> | undefined)?.[0];
  const msg = choice?.message ?? { role: "assistant", content: "" };
  const content: Block[] = [];
  if (typeof msg.content === "string" && msg.content) content.push({ type: "text", text: msg.content });
  for (const tc of msg.tool_calls ?? []) {
    const fn = tc.function as { name?: string; arguments?: string } | undefined;
    let input: unknown = {};
    try {
      input = JSON.parse(fn?.arguments || "{}");
    } catch {
      input = { _raw: fn?.arguments ?? "" };
    }
    content.push({ type: "tool_use", id: String(tc.id ?? `toolu_${crypto.randomBytes(8).toString("hex")}`), name: fn?.name ?? "", input });
  }
  const usage = (json.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined) ?? {};
  return {
    id: msgId(),
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: STOP[choice?.finish_reason ?? "stop"] ?? "end_turn",
    stop_sequence: null,
    usage: { input_tokens: usage.prompt_tokens ?? 0, output_tokens: usage.completion_tokens ?? 0 }
  };
}

// ---------------------------------------------------------------- SSE helpers

async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader();
  const utf8 = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      buf += utf8.decode(r.value, { stream: true });
      let sep: number;
      while ((sep = buf.search(/\r?\n\r?\n/)) !== -1) {
        const raw = buf.slice(0, sep);
        buf = buf.slice(sep).replace(/^\r?\n\r?\n/, "");
        let event = "message";
        const data: string[] = [];
        for (const line of raw.split(/\r?\n/)) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
        }
        if (data.length) yield { event, data: data.join("\n") };
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

// ---------------------------------------------------------------- mount

export function mountAnthropic(app: Express, ctx: AnthropicCtx): void {
  const { makeError } = ctx;

  /** Guard, cloak, and say how many values were replaced */
  const prepare = async (req: Request, key: InternalKey, state: SwaparangState) => {
    let leave: () => void = () => {};
    if (ctx.ownerGate) {
      try {
        leave = await ctx.ownerGate.enter(key.owner);
      } catch (e) {
        throw makeError(429, (e as Error).message, "rate_limit_error");
      }
    }
    try {
      return await runFor(key.owner, () => prepareInner(req, key, state));
    } finally {
      leave();
    }
  };
  const prepareInner = async (req: Request, key: InternalKey, state: SwaparangState) => {
    const body = req.body as Record<string, unknown>;
    if (!Array.isArray(body.messages) || body.messages.length === 0) throw makeError(400, "messages: must be a non-empty list.");
    if (body.metadata && typeof body.metadata === "object") delete (body.metadata as Record<string, unknown>).user_id; // often an email or account id
    const loops = watchLoops(body.messages);
    const rules = ctx.rulesFor(key.owner);
    const { slots, toolInputs, images, pdfs } = collectAnthropic(body, key, makeError);
    for (const { block, file, name, word } of pdfs) {
      const pdf = await (word ? wordText(file, name, ctx) : pdfText(file, name, { ...ctx, allowScans: key.allowImages })).catch((e) => {
        throw e instanceof PdfError ? makeError(e.status, e.message, e.status === 503 ? "api_error" : "invalid_request_error", e.code) : e;
      });
      for (const f of ["source", "title", "context", "citations"]) delete block[f];
      block.type = "text";
      block.text = pdf.text;
    }
    const tooMuch = tooMuchText(slots.reduce((n, s) => n + s.get().length, 0) + toolInputs.reduce((n, b) => n + (JSON.stringify(b.input) ?? "").length, 0));
    if (tooMuch) throw makeError(413, tooMuch, "invalid_request_error", "text_too_long");
    const mix = emptyMix();
    for (const sl of slots) addText(mix, sl.get());
    mix.images = images.length;
    for (const p of pdfs) addFile(mix, p.name || (p.word ? "document.docx" : "document.pdf"));
    const stages: { modelsMs?: number; imagesMs?: number } = {};
    const rec0 = callContext(req);
    if (rec0) {
      rec0.content = mix;
      rec0.stages = stages;
    }
    const querySlots = slots.filter((s) => s.scope === "query");
    const dataSlots = slots.filter((s) => s.scope === "data");
    const queryText = querySlots.map((s) => s.get()).join("\n");
    const convo: SheetTable = { sheetName: "conversation", headers: ["content"], rows: dataSlots.map((s) => ({ content: s.get() })) };
    const pre = await applyModelGuards(guardRequest(queryText, [convo], rules), rules, { classify: ctx.classify });
    if (pre.report.blocked) {
      const rule = rules.find((r) => r.name === pre.report.blockedBy);
      return { blocked: `Blocked by guardrail "${pre.report.blockedBy}"${rule?.message ? `: ${rule.message}` : ""}`, rules, replaced: 0 };
    }
    if (pre.query !== queryText && querySlots.length > 0) {
      querySlots[0].set(pre.query);
      for (const s of querySlots.slice(1)) s.set("");
    }
    pre.tables[0].rows.forEach((r, i) => {
      if (r.content !== dataSlots[i].get()) dataSlots[i].set(String(r.content ?? ""));
    });
    let replaced = 0;
    if (ctx.textModel) {
      const t0 = Date.now();
      try {
        replaced += (await ctx.textModel(slots.map((s) => ({ text: s.get(), typed: !!s.typed })), state)).added;
      } catch (e) {
        throw makeError(503, (e as Error).message, "api_error", "text_model_unavailable");
      } finally {
        stages.modelsMs = Date.now() - t0;
      }
    }
    // what the person sent, before cloaking: a number in the reply that isn't here or in the vault was made up
    const known = knownValues([...slots.map((s) => s.get()), ...toolInputs.map((b) => JSON.stringify(b.input))].join("\n"));
    // twice: a value recognised only in a later message is then hidden in the earlier ones too
    const seeded = replaced;
    const texts = slots.map((s) => s.get());
    const inputs = toolInputs.map((b) => b.input);
    for (const again of [false, true]) {
      replaced = seeded;
      for (const [i, s] of slots.entries()) {
        if (!texts[i].trim()) continue;
        const enc = await encodeRepeated(texts[i], state, { maxRows: s.tool ? tableRowLimit() : undefined });
        replaced += enc.matchCount;
        s.set(enc.cloaked);
      }
      for (const [i, b] of toolInputs.entries()) {
        b.input = await mapStrings(inputs[i], async (s) => {
          const enc = await encodeRepeated(s, state);
          replaced += enc.matchCount;
          return enc.cloaked;
        });
      }
      if (!again && slots.length + toolInputs.length < 2) break;
    }
    loops.addNotes();
    if (ctx.ocr && images.length) {
      const t0 = Date.now();
      for (const b of images) {
        const src = b.source!;
        let r;
        try {
          r = await cloakImage(Buffer.from(String(src.data), "base64"), state, ctx.ocr, ctx.textModel, { documents: ctx.documents });
        } catch (e) {
          if (e instanceof DocumentBlockedError && e.decision.retry) throw makeError(503, e.message, "api_error", "document_check_unavailable");
          if (e instanceof DocumentBlockedError) {
            (mix.documents ??= []).push({ type: e.decision.document.type, action: "block", confidence: e.decision.document.confidence });
            throw makeError(422, e.message, "invalid_request_error", "document_blocked");
          }
          throw makeError(503, `Couldn't check an image for personal data, so the request wasn't sent: ${(e as Error).message}`, "api_error", "ocr_unavailable");
        }
        if (r.cached) mix.imagesCached++;
        replaced += r.replaced;
        if (r.document) (mix.documents ??= []).push({ type: r.document.document.type, action: r.document.action, confidence: r.document.document.confidence });
        if (r.textOnly && r.document) {
          const text = textOnlyNote(r.document.document, r.text);
          delete b.source;
          b.type = "text";
          b.text = text;
        } else if (r.replaced) {
          src.data = r.image.toString("base64");
          src.media_type = "image/png";
        }
      }
      stages.imagesMs = Date.now() - t0;
    }
    // the request as sent settles a lone first name or surname the reply uses ("Hi Nikhil,")
    return { blocked: undefined, rules, replaced, known, sentText: slots.map((s) => s.get()).join("\n") };
  };

  const nativeHeaders = (req: Request, conn: Connection) => {
    const { base, headers } = ctx.upstream(conn);
    const h: Record<string, string> = { "content-type": "application/json", "anthropic-version": String(req.headers["anthropic-version"] ?? "2023-06-01") };
    if (headers["x-api-key"]) h["x-api-key"] = headers["x-api-key"];
    if (req.headers["anthropic-beta"]) h["anthropic-beta"] = String(req.headers["anthropic-beta"]);
    return { base, headers: h };
  };

  const modelFor = (req: Request, conn: Connection, native: boolean) => {
    const requested = typeof req.body?.model === "string" ? req.body.model.trim() : "";
    if (!requested || requested === "default") return conn.defaultModel || "local-model";
    // Claude model names mean nothing to other backends: use the connection's model
    if (!native && /^claude/i.test(requested)) return conn.defaultModel || requested;
    return requested;
  };

  const messages = async (req: Request, res: Response) => {
    const started = Date.now();
    let key: InternalKey | undefined;
    try {
      const auth = ctx.authenticate(req);
      key = auth.key;
      const conn = auth.conn;
      const state = ctx.vaultFor(key.owner);
      const stream = req.body.stream === true;
      // an agent stuck on one failing command: end the turn here, without calling the AI service
      const stop = Array.isArray(req.body.messages) ? watchLoops(req.body.messages).stop : undefined;
      if (stop) {
        const text = loopStopText(stop);
        const model = typeof req.body.model === "string" ? req.body.model : "swaparang";
        const seen = callContext(req);
        if (seen) {
          seen.model = model;
          seen.stream = stream;
          seen.reply = text;
        }
        const message = { id: msgId(), type: "message", role: "assistant", model, content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } };
        if (stream) {
          res.setHeader("content-type", "text/event-stream; charset=utf-8");
          res.setHeader("cache-control", "no-cache");
          const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
          send("message_start", { message: { ...message, content: [], stop_reason: null } });
          send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
          send("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
          send("content_block_stop", { index: 0 });
          send("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 0 } });
          send("message_stop", {});
          res.end();
        } else res.json(message);
        ctx.report(key, req, { keyId: key.id, owner: key.owner, replaced: 0, ms: Date.now() - started, stream });
        return;
      }
      const prep = await prepare(req, key, state);
      if (prep.blocked) {
        ctx.report(key, req, { keyId: key.id, owner: key.owner, replaced: 0, blocked: prep.blocked, ms: Date.now() - started, stream });
        throw makeError(422, prep.blocked, "invalid_request_error", "guardrail_blocked");
      }
      const native = conn.kind === "anthropic";
      const model = modelFor(req, conn, native);
      const rec = callContext(req);
      if (rec) {
        rec.model = model;
        rec.stream = stream;
        rec.sent = lastUserText(req.body.messages);
        rec.replaced = prep.replaced;
        rec.forwardAt = Date.now();
      }
      const decodeOut = (s: string) => decodeText(s, state, { context: prep.sentText }).restored;
      // decode, then check: stand-ins left over are put back, made-up personal numbers are noted once
      const checks: ReplyCheck[] = [];
      const noted = new Set<string>();
      const known = prep.known ?? new Set<string>();
      const decodeChecked = (s: string) => {
        const r = checkReply(decodeOut(s), state, known);
        checks.push(r.check);
        return r.text;
      };
      const noteNow = () => {
        const fresh = checks.flatMap((c) => c.invented).filter((x) => !noted.has(x.value) && noted.add(x.value));
        return inventedNote({ fixed: 0, invented: [...new Map(fresh.map((x) => [x.value, x])).values()] });
      };
      const longest = state.vault.allFakesLongestFirst()[0]?.fake.length ?? 0;
      const holdback = Math.min(longest, 160) + 8;
      let withheld = false;
      const segment = (s: string) => {
        if (withheld) return "";
        const g = guardResponse(decodeChecked(s), prep.rules);
        if (g.report.blocked) withheld = true;
        return g.text;
      };

      const abort = new AbortController();
      res.on("close", () => {
        if (!res.writableFinished) abort.abort();
      });
      const timeout = setTimeout(() => abort.abort(), 10 * 60_000);
      const call = async (base: string, path: string, headers: Record<string, string>, body: Record<string, unknown>) => {
        let up: globalThis.Response;
        let hint: string | undefined;
        try {
          const r = await postWithModel(conn.id, base + path, base, headers, body, abort.signal);
          ({ up, hint } = r);
          if (rec) rec.model = r.model;
        } catch (err) {
          clearTimeout(timeout);
          throw makeError(502, `Couldn't reach ${conn.name}: ${(err as Error).message}`, "api_error");
        }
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
          throw makeError(up.status >= 500 ? 502 : up.status, `${conn.name}: ${hint ? `${hint} (${msg.trim()})` : msg}`, "api_error");
        }
        return up;
      };
      const providerDone = () => {
        if (rec) rec.providerDoneAt = Date.now();
      };

      res.setHeader("x-swaparang-values-replaced", String(prep.replaced));

      res.setHeader("x-cloak-values-replaced", String(prep.replaced)); // the old name, for apps that read it
      let up: globalThis.Response;
      // the gateway's system prompt goes in after cloaking: never checked, cloaked or traced as the person's text
      const fwd = withAnthropicSystemNote(req.body, ctx.systemNote);
      if (native) {
        const { base, headers } = nativeHeaders(req, conn);
        up = await call(base, "/messages", headers, { ...fwd, model });
      } else {
        const { base, headers } = ctx.upstream(conn);
        up = await call(base, "/chat/completions", headers, toChatCompletions(fwd, model) as Record<string, unknown>);
      }

      // ---------- non-streamed
      if (!stream) {
        clearTimeout(timeout);
        const raw = (await up.json()) as Record<string, unknown>;
        providerDone();
        const msg = native ? raw : fromChatCompletion(raw, model);
        if (rec) {
          rec.reply = ((msg.content as Block[] | undefined) ?? []).map((b) => (b.type === "text" && typeof b.text === "string" ? b.text : "")).join("");
          const u = msg.usage as { input_tokens?: number; output_tokens?: number } | undefined;
          rec.inputTokens = u?.input_tokens;
          rec.outputTokens = u?.output_tokens;
        }
        for (const b of (msg.content as Block[] | undefined) ?? []) {
          if (b.type === "text" && typeof b.text === "string") b.text = guardResponse(decodeChecked(b.text), prep.rules).text + noteNow();
          else if (b.type === "tool_use") b.input = fixCommand(String(b.name ?? ""), decodeDeep(b.input, decodeOut));
        }
        res.setHeader("x-swaparang-reply-check", checkSummary(checks));
        ctx.report(key, req, { keyId: key.id, owner: key.owner, replaced: prep.replaced, ms: Date.now() - started, stream });
        res.json(msg);
        return;
      }

      // ---------- streamed
      res.setHeader("content-type", "text/event-stream; charset=utf-8");
      res.setHeader("cache-control", "no-cache");
      res.setHeader("connection", "keep-alive");
      res.flushHeaders?.();
      const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      const decoders = new Map<number, InstanceType<AnthropicCtx["StreamDecoder"]>>();
      const decoderFor = (i: number) => {
        let d = decoders.get(i);
        if (!d) decoders.set(i, (d = new ctx.StreamDecoder(state, holdback, segment)));
        return d;
      };

      try {
        if (native) {
          const toolJson = new Map<number, string>();
          const kinds = new Map<number, string>();
          const toolNames = new Map<number, string>();
          for await (const ev of sseEvents(up.body!)) {
            let data: Record<string, unknown>;
            try {
              data = JSON.parse(ev.data);
            } catch {
              continue;
            }
            const index = Number(data.index ?? -1);
            if (ev.event === "content_block_start") {
              const cb = data.content_block as Block;
              kinds.set(index, String(cb?.type ?? ""));
              if (cb?.type === "tool_use") {
                toolJson.set(index, "");
                toolNames.set(index, String(cb.name ?? ""));
              }
              send(ev.event, data);
            } else if (ev.event === "content_block_delta") {
              markFirstToken(rec);
              const delta = data.delta as { type?: string; text?: string; partial_json?: string };
              if (delta?.type === "text_delta") {
                const out = decoderFor(index).push(delta.text ?? "");
                if (out) send(ev.event, { ...data, delta: { type: "text_delta", text: out } });
              } else if (delta?.type === "input_json_delta" && toolJson.has(index)) {
                toolJson.set(index, toolJson.get(index)! + (delta.partial_json ?? ""));
              } else send(ev.event, data);
            } else if (ev.event === "content_block_stop") {
              if (kinds.get(index) === "text") {
                const rest = decoderFor(index).flush() + noteNow();
                if (rest) send("content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: rest } });
              } else if (toolJson.has(index)) {
                send("content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: fixCommand(toolNames.get(index), decodeJsonText(toolJson.get(index)!, decodeOut)) } });
                toolJson.delete(index);
              }
              send(ev.event, data);
            } else send(ev.event, data);
          }
        } else {
          // Chat Completions chunks -> Anthropic events
          send("message_start", { type: "message_start", message: { id: msgId(), type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } });
          let textIndex = -1;
          let nextIndex = 0;
          const tools = new Map<number, { index: number; id: string; name: string; args: string }>();
          let stopReason = "end_turn";
          let usage = { input_tokens: 0, output_tokens: 0 };
          const closeText = () => {
            if (textIndex < 0) return;
            const rest = decoderFor(textIndex).flush() + noteNow();
            if (rest) send("content_block_delta", { type: "content_block_delta", index: textIndex, delta: { type: "text_delta", text: rest } });
            send("content_block_stop", { type: "content_block_stop", index: textIndex });
            textIndex = -1;
          };
          for await (const ev of sseEvents(up.body!)) {
            if (ev.data === "[DONE]") break;
            let chunk: { choices?: Array<{ delta?: { content?: string | null; tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }> }; finish_reason?: string | null }>; usage?: { prompt_tokens?: number; completion_tokens?: number } };
            try {
              chunk = JSON.parse(ev.data);
            } catch {
              continue;
            }
            if (chunk.usage) usage = { input_tokens: chunk.usage.prompt_tokens ?? 0, output_tokens: chunk.usage.completion_tokens ?? 0 };
            const ch = chunk.choices?.[0];
            if (!ch) continue;
            const d = ch.delta as Record<string, unknown> | undefined;
            if (d && (d.content || (d.tool_calls as unknown[] | undefined)?.length || d.reasoning_content || d.reasoning)) markFirstToken(rec);
            const text = ch.delta?.content;
            if (typeof text === "string" && text) {
              if (textIndex < 0) {
                textIndex = nextIndex++;
                send("content_block_start", { type: "content_block_start", index: textIndex, content_block: { type: "text", text: "" } });
              }
              const out = decoderFor(textIndex).push(text);
              if (out) send("content_block_delta", { type: "content_block_delta", index: textIndex, delta: { type: "text_delta", text: out } });
            }
            for (const tc of ch.delta?.tool_calls ?? []) {
              const n = tc.index ?? 0;
              let t = tools.get(n);
              if (!t) {
                closeText();
                t = { index: nextIndex++, id: tc.id ?? `toolu_${crypto.randomBytes(8).toString("hex")}`, name: tc.function?.name ?? "", args: "" };
                tools.set(n, t);
              }
              if (tc.id) t.id = tc.id;
              if (tc.function?.name) t.name = tc.function.name;
              if (tc.function?.arguments) t.args += tc.function.arguments;
            }
            if (ch.finish_reason) stopReason = STOP[ch.finish_reason] ?? "end_turn";
          }
          closeText();
          for (const t of tools.values()) {
            send("content_block_start", { type: "content_block_start", index: t.index, content_block: { type: "tool_use", id: t.id, name: t.name, input: {} } });
            send("content_block_delta", { type: "content_block_delta", index: t.index, delta: { type: "input_json_delta", partial_json: fixCommand(t.name, decodeJsonText(t.args || "{}", decodeOut)) } });
            send("content_block_stop", { type: "content_block_stop", index: t.index });
          }
          if (tools.size && stopReason === "end_turn") stopReason = "tool_use";
          send("message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } });
          send("message_stop", { type: "message_stop" });
        }
      } finally {
        clearTimeout(timeout);
        providerDone();
      }
      ctx.report(key, req, { keyId: key.id, owner: key.owner, replaced: prep.replaced, ms: Date.now() - started, stream });
      res.end();
    } catch (err) {
      sendAnthropicError(res, err);
    }
  };

  /** Token counting: native passthrough (on the cloaked request), estimate for other backends. Not metered. */
  const countTokens = async (req: Request, res: Response) => {
    try {
      const { key, conn } = ctx.authenticate(req);
      const state = ctx.vaultFor(key.owner);
      const prep = await prepare(req, key, state);
      if (prep.blocked) throw makeError(422, prep.blocked, "invalid_request_error", "guardrail_blocked");
      if (conn.kind === "anthropic") {
        const { base, headers } = nativeHeaders(req, conn);
        const up = await fetchUpstream(`${base}/messages/count_tokens`, { method: "POST", headers, body: JSON.stringify({ ...req.body, model: modelFor(req, conn, true) }) });
        res.status(up.status).type("application/json").send(await up.text());
        return;
      }
      const chars = JSON.stringify({ system: req.body.system, messages: req.body.messages, tools: req.body.tools }).length;
      res.json({ input_tokens: Math.ceil(chars / 3.5) });
    } catch (err) {
      sendAnthropicError(res, err);
    }
  };

  for (const prefix of ["/v1", "/anthropic/v1"]) {
    app.post(`${prefix}/messages`, messages);
    app.post(`${prefix}/messages/count_tokens`, countTokens);
  }
}
