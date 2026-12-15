// SPDX-License-Identifier: AGPL-3.0-only
/**
 * What the gateway saw: one record per call to /v1/chat/completions or /v1/messages, kept in memory
 * (a ring buffer, lost on restart). Text is kept only as it was sent to the provider and as it came
 * back from it, so it holds stand-ins, never the real values. Each owner sees only their own calls.
 */
import crypto from "node:crypto";
import type { Request } from "express";
import { mixKinds, type ContentMix } from "./content-profile.js";

/** time spent in each slow step before forwarding */
export interface StageTimes {
  /** text and decision models (seeding the vault) */
  modelsMs?: number;
  /** reading and painting images */
  imagesMs?: number;
}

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
  /** what the request held: characters per text kind, images, files (no text) */
  content?: ContentMix;
  stages?: StageTimes;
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
  content?: ContentMix;
  stages?: StageTimes;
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
    reply: capText(ctx.reply),
    content: ctx.content,
    stages: ctx.stages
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
  /** what came in: per kind of content, the calls that held it, how much, and Swaparang's own time */
  byContent: ContentRow[];
}

export interface ContentRow {
  /** prose, data, log, code, blob, image, file:<ext> */
  kind: string;
  calls: number;
  /** characters (text kinds), images (image) or files (file:<ext>) */
  amount: number;
  /** images whose reading came from the cache */
  cached?: number;
  /** Swaparang's own time (before forwarding) on calls holding this kind */
  cloakMedianMs: number | null;
  modelsMedianMs: number | null;
  imagesMedianMs: number | null;
}

/** Content kinds across calls, most frequent first */
export function contentRows(calls: GatewayCall[]): ContentRow[] {
  const rows = new Map<string, { calls: number; amount: number; cached: number; cloak: number[]; models: number[]; images: number[] }>();
  for (const c of calls) {
    if (!c.content) continue;
    for (const kind of mixKinds(c.content)) {
      let r = rows.get(kind);
      if (!r) rows.set(kind, (r = { calls: 0, amount: 0, cached: 0, cloak: [], models: [], images: [] }));
      r.calls++;
      if (kind === "image") {
        r.amount += c.content.images;
        r.cached += c.content.imagesCached;
      } else if (kind.startsWith("file:")) r.amount += c.content.files[kind.slice(5)] ?? 0;
      else r.amount += c.content.text[kind as keyof ContentMix["text"]] ?? 0;
      if (c.cloakMs !== undefined) r.cloak.push(c.cloakMs);
      if (c.stages?.modelsMs !== undefined) r.models.push(c.stages.modelsMs);
      if (c.stages?.imagesMs !== undefined) r.images.push(c.stages.imagesMs);
    }
  }
  const med = (a: number[]) => pct([...a].sort((x, y) => x - y), 0.5);
  return [...rows.entries()]
    .map(([kind, r]) => ({ kind, calls: r.calls, amount: r.amount, ...(kind === "image" ? { cached: r.cached } : {}), cloakMedianMs: med(r.cloak), modelsMedianMs: med(r.models), imagesMedianMs: med(r.images) }))
    .sort((a, b) => b.calls - a.calls);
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
      .sort((a, b) => b.calls - a.calls),
    byContent: contentRows(calls)
  };
}

/** Counts for one quarter-hour (or a sum of them) */
export interface CallCounts {
  calls: number;
  ok: number;
  blocked: number;
  errors: number;
  refused: number;
  /** HTTP 503: the text or decision model was not reachable */
  unavailable: number;
  values: number;
}
const COUNT_KEYS = ["calls", "ok", "blocked", "errors", "refused", "unavailable", "values"] as const;
const zero = (): CallCounts => ({ calls: 0, ok: 0, blocked: 0, errors: 0, refused: 0, unavailable: 0, values: 0 });
const add = (a: CallCounts, b: CallCounts) => {
  for (const k of COUNT_KEYS) a[k] += b[k];
  return a;
};

const BUCKET_MS = 15 * 60_000;
const KEEP_MS = 31 * 86_400_000;
const DAY_MS = 86_400_000;

export class GatewayTraffic {
  private calls: GatewayCall[] = [];
  /** Counters per quarter-hour, owner and key: these outlive the ring buffer (still lost on restart) */
  private buckets = new Map<string, { at: number; owner: string; keyId: string; n: CallCounts }>();
  readonly since = new Date().toISOString();
  constructor(private max = 500) {}

  record(call: GatewayCall): GatewayCall {
    this.calls.push(call);
    if (this.calls.length > this.max) this.calls.splice(0, this.calls.length - this.max);
    this.count(call);
    return call;
  }

  private count(call: GatewayCall) {
    const t = Date.parse(call.at);
    const at = t - (t % BUCKET_MS);
    const id = `${at}\u0000${call.owner}\u0000${call.keyId ?? ""}`;
    let b = this.buckets.get(id);
    if (!b) {
      b = { at, owner: call.owner, keyId: call.keyId ?? "", n: zero() };
      this.buckets.set(id, b);
      const cutoff = Date.now() - KEEP_MS;
      for (const [k, v] of this.buckets) if (v.at < cutoff) this.buckets.delete(k);
    }
    b.n.calls++;
    b.n[call.status === "ok" ? "ok" : call.status === "blocked" ? "blocked" : call.status === "refused" ? "refused" : "errors"]++;
    if (call.httpStatus === 503) b.n.unavailable++;
    b.n.values += call.replaced;
  }

  /** Newest first. owner undefined: everything (admins); otherwise that owner's calls only */
  list(opts: { owner?: string; limit?: number } = {}): GatewayCall[] {
    const mine = opts.owner === undefined ? this.calls : this.calls.filter((c) => c.owner === opts.owner);
    return mine.slice(-(opts.limit ?? 100)).reverse();
  }

  /** Quarter-hour counters (owner undefined: everyone) from `from` (ms) on */
  counters(opts: { owner?: string; from?: number } = {}) {
    const from = opts.from ?? 0;
    return [...this.buckets.values()].filter((b) => b.at >= from && (opts.owner === undefined || b.owner === opts.owner));
  }

  clear(owner?: string): void {
    this.calls = owner === undefined ? [] : this.calls.filter((c) => c.owner !== owner);
    for (const [k, v] of this.buckets) if (owner === undefined || v.owner === owner) this.buckets.delete(k);
  }

  size(): number {
    return this.calls.length;
  }
}

export interface OverviewKey {
  id: string;
  name: string;
  owner: string;
  prefix: string;
  lastUsedAt?: string;
  usage?: Record<string, { chat: number; mcp: number; values: number }>;
}

export interface GatewayOverview {
  /** counters start when the server started */
  since: string;
  /** minutes added to UTC to get the viewer's local time, used for "today" and the day buckets */
  tzOffsetMin: number;
  today: CallCounts;
  week: CallCounts;
  /** month to date, from the per-key counters saved with the keys (survive restarts) */
  month: { month: string; calls: number; values: number };
  latency: { sample: number; medianMs: number | null; p95Ms: number | null; cloakMedianMs: number | null };
  keys: { total: number; activeWeek: number };
  /** oldest first, one entry per local day */
  daily: Array<CallCounts & { day: string }>;
  byKey: Array<{ id: string; name: string; prefix: string; owner: string; week: number; values: number; failed: number; month: number; lastUsedAt?: string }>;
  /** admins only */
  byOwner?: Array<{ owner: string; week: number; values: number; failed: number; keys: number }>;
}

/** The numbers behind the dashboard's KPI row. Owner undefined = everyone (admins) */
export function overview(
  traffic: GatewayTraffic,
  opts: { owner?: string; keys: OverviewKey[]; tzOffsetMin?: number; days?: number; ownerName?: (id: string) => string; now?: number }
): GatewayOverview {
  const now = opts.now ?? Date.now();
  const tz = Math.max(-840, Math.min(840, Math.round(opts.tzOffsetMin ?? 0)));
  const days = Math.max(1, Math.min(31, opts.days ?? 14));
  const localNow = now + tz * 60_000;
  const todayStart = localNow - (localNow % DAY_MS) - tz * 60_000;
  const firstDay = todayStart - (days - 1) * DAY_MS;
  const weekStart = todayStart - 6 * DAY_MS;
  const buckets = traffic.counters({ owner: opts.owner, from: Math.min(firstDay, weekStart) });

  const daily = Array.from({ length: days }, (_, i) => ({ day: new Date(firstDay + i * DAY_MS + tz * 60_000).toISOString().slice(0, 10), ...zero() }));
  const today = zero();
  const week = zero();
  const perKey = new Map<string, CallCounts>();
  const perOwner = new Map<string, CallCounts>();
  for (const b of buckets) {
    const i = Math.floor((b.at - firstDay) / DAY_MS);
    if (i >= 0 && i < days) add(daily[i], b.n);
    if (b.at >= todayStart) add(today, b.n);
    if (b.at >= weekStart) {
      add(week, b.n);
      if (b.keyId) add((perKey.get(b.keyId) ?? perKey.set(b.keyId, zero()).get(b.keyId)!), b.n);
      if (b.owner) add((perOwner.get(b.owner) ?? perOwner.set(b.owner, zero()).get(b.owner)!), b.n);
    }
  }

  const recent = traffic.list({ owner: opts.owner, limit: 500 }).filter((c) => c.status === "ok" && Date.parse(c.at) >= weekStart);
  const ms = recent.map((c) => c.ms).sort((a, b) => a - b);
  const cloak = recent.map((c) => c.cloakMs).filter((v): v is number => typeof v === "number").sort((a, b) => a - b);

  const month = monthKey(now);
  const used = (k: OverviewKey) => {
    const u = k.usage?.[month];
    return u ? { calls: u.chat + u.mcp, values: u.values } : { calls: 0, values: 0 };
  };
  const failed = (n: CallCounts | undefined) => (n ? n.errors + n.refused : 0);
  const name = opts.ownerName ?? ((id: string) => id);

  const keyOwners = new Map<string, number>();
  for (const k of opts.keys) keyOwners.set(k.owner, (keyOwners.get(k.owner) ?? 0) + 1);

  return {
    since: traffic.since,
    tzOffsetMin: tz,
    today,
    week,
    month: { month, calls: opts.keys.reduce((s, k) => s + used(k).calls, 0), values: opts.keys.reduce((s, k) => s + used(k).values, 0) },
    latency: { sample: ms.length, medianMs: pct(ms, 0.5), p95Ms: pct(ms, 0.95), cloakMedianMs: pct(cloak, 0.5) },
    keys: { total: opts.keys.length, activeWeek: opts.keys.filter((k) => k.lastUsedAt && Date.parse(k.lastUsedAt) >= weekStart).length },
    daily,
    byKey: opts.keys
      .map((k) => ({ id: k.id, name: k.name, prefix: k.prefix, owner: name(k.owner), week: perKey.get(k.id)?.calls ?? 0, values: perKey.get(k.id)?.values ?? 0, failed: failed(perKey.get(k.id)), month: used(k).calls, lastUsedAt: k.lastUsedAt }))
      .sort((a, b) => b.week - a.week || b.month - a.month),
    ...(opts.owner === undefined
      ? {
          byOwner: [...new Set([...perOwner.keys(), ...keyOwners.keys()])]
            .map((o) => ({ owner: name(o), week: perOwner.get(o)?.calls ?? 0, values: perOwner.get(o)?.values ?? 0, failed: failed(perOwner.get(o)), keys: keyOwners.get(o) ?? 0 }))
            .sort((a, b) => b.week - a.week)
        }
      : {})
  };
}

const monthKey = (t: number) => new Date(t).toISOString().slice(0, 7);
