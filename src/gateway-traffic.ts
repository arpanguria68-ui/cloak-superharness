// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What the gateway saw: one record per call to /v1/chat/completions or /v1/messages, kept in memory
 * (a ring buffer, lost on restart). Text is kept only as it was sent to the provider and as it came
 * back from it, so it holds stand-ins, never the real values. Each owner sees only their own calls.
 */
import crypto from "node:crypto";
import type { Request } from "express";

export type CallStatus = "ok" | "blocked" | "error" | "refused";

export interface GatewayCall {
  id: string;
  at: string;
  api: "openai" | "anthropic";
  path: string;
  /** key owner; empty for requests without a valid key (shown to admins only) */
  owner: string;
  keyId?: string;
  keyName?: string;
  connectionId?: string;
  connectionName?: string;
  model?: string;
  stream: boolean;
  status: CallStatus;
  httpStatus: number;
  error?: string;
  blockedBy?: string;
  /** values swapped for stand-ins in this request */
  replaced: number;
  ms: number;
  /** time spent before forwarding (checks, decision model, cloaking) */
  cloakMs?: number;
  /** time the provider took, from forwarding to its full reply */
  providerMs?: number;
  /** streamed calls: from forwarding to the provider's first token (text, reasoning or tool call) */
  firstTokenMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  /** newest user message as the provider received it (stand-ins) */
  sent?: string;
  /** the provider's reply before real values were put back (stand-ins) */
  reply?: string;
  trace?: { langfuse?: string; langsmith?: string; error?: string };
}

/** Filled in by the gateway handlers as a request goes through */
export interface CallContext {
  api: "openai" | "anthropic";
  started: number;
  keyId?: string;
  keyName?: string;
  owner?: string;
  connectionId?: string;
  connectionName?: string;
  model?: string;
  stream?: boolean;
  replaced?: number;
  blockedBy?: string;
  forwardAt?: number;
  providerDoneAt?: number;
  firstTokenAt?: number;
  inputTokens?: number;
  outputTokens?: number;
  sent?: string;
  reply?: string;
  error?: string;
}

const TEXT_CAP = 2000;
export const capText = (s: string | undefined) => (s === undefined ? undefined : s.length > TEXT_CAP ? `${s.slice(0, TEXT_CAP)}…` : s);

const CTX = Symbol("cloakCall");
type WithCtx = Request & { [CTX]?: CallContext };

export function callContext(req: Request): CallContext | undefined {
  return (req as WithCtx)[CTX];
}
export function startCall(req: Request, api: CallContext["api"]): CallContext {
  const ctx: CallContext = { api, started: Date.now() };
  (req as WithCtx)[CTX] = ctx;
  return ctx;
}

/** Note when the provider's first token arrives (once per call) */
export function markFirstToken(ctx: CallContext | undefined): void {
  if (ctx && ctx.firstTokenAt === undefined) ctx.firstTokenAt = Date.now();
}

/** Turn a finished request's context into a record */
export function finishCall(ctx: CallContext, path: string, httpStatus: number): GatewayCall {
  const now = Date.now();
  const status: CallStatus = ctx.blockedBy ? "blocked" : !ctx.keyId ? "refused" : httpStatus >= 400 || ctx.error ? "error" : "ok";
  return {
    id: crypto.randomUUID(),
    at: new Date(ctx.started).toISOString(),
    api: ctx.api,
    path,
    owner: ctx.owner ?? "",
    keyId: ctx.keyId,
    keyName: ctx.keyName,
    connectionId: ctx.connectionId,
    connectionName: ctx.connectionName,
    model: ctx.model,
    stream: !!ctx.stream,
    status,
    httpStatus,
    error: capText(ctx.error),
    blockedBy: ctx.blockedBy,
    replaced: ctx.replaced ?? 0,
    ms: now - ctx.started,
    cloakMs: ctx.forwardAt ? ctx.forwardAt - ctx.started : undefined,
    providerMs: ctx.forwardAt && ctx.providerDoneAt ? ctx.providerDoneAt - ctx.forwardAt : undefined,
    firstTokenMs: ctx.forwardAt && ctx.firstTokenAt ? ctx.firstTokenAt - ctx.forwardAt : undefined,
    inputTokens: ctx.inputTokens,
    outputTokens: ctx.outputTokens,
    sent: capText(ctx.sent),
    reply: capText(ctx.reply)
  };
}

const pct = (sorted: number[], p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))] : null);

export interface TrafficSummary {
  total: number;
  ok: number;
  blocked: number;
  errors: number;
  refused: number;
  valuesHidden: number;
  medianMs: number | null;
  p95Ms: number | null;
  byConnection: Array<{ name: string; calls: number; failed: number; medianMs: number | null; p95Ms: number | null; valuesHidden: number }>;
}

export function summarize(calls: GatewayCall[]): TrafficSummary {
  const done = calls.filter((c) => c.status === "ok").map((c) => c.ms).sort((a, b) => a - b);
  const groups = new Map<string, GatewayCall[]>();
  for (const c of calls) {
    if (c.status === "refused") continue;
    const name = c.connectionName ?? "(unknown)";
    groups.set(name, [...(groups.get(name) ?? []), c]);
  }
  return {
    total: calls.length,
    ok: calls.filter((c) => c.status === "ok").length,
    blocked: calls.filter((c) => c.status === "blocked").length,
    errors: calls.filter((c) => c.status === "error").length,
    refused: calls.filter((c) => c.status === "refused").length,
    valuesHidden: calls.reduce((s, c) => s + c.replaced, 0),
    medianMs: pct(done, 0.5),
    p95Ms: pct(done, 0.95),
    byConnection: [...groups.entries()]
      .map(([name, list]) => {
        const ms = list.filter((c) => c.status === "ok").map((c) => c.ms).sort((a, b) => a - b);
        return { name, calls: list.length, failed: list.filter((c) => c.status !== "ok").length, medianMs: pct(ms, 0.5), p95Ms: pct(ms, 0.95), valuesHidden: list.reduce((s, c) => s + c.replaced, 0) };
      })
      .sort((a, b) => b.calls - a.calls)
  };
}

export class GatewayTraffic {
  private calls: GatewayCall[] = [];
  constructor(private max = 500) {}

  record(call: GatewayCall): GatewayCall {
    this.calls.push(call);
    if (this.calls.length > this.max) this.calls.splice(0, this.calls.length - this.max);
    return call;
  }

  /** Newest first. owner undefined: everything (admins); otherwise that owner's calls only */
  list(opts: { owner?: string; limit?: number } = {}): GatewayCall[] {
    const mine = opts.owner === undefined ? this.calls : this.calls.filter((c) => c.owner === opts.owner);
    return mine.slice(-(opts.limit ?? 100)).reverse();
  }

  clear(owner?: string): void {
    this.calls = owner === undefined ? [] : this.calls.filter((c) => c.owner !== owner);
  }

  size(): number {
    return this.calls.length;
  }
}
