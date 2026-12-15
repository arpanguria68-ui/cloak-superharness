// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Guest mode: try Swaparang without an account, up to a budget in US dollars.
 *
 * A guest is a random id in a cookie. Each guest gets a sandbox of their own, in memory only:
 * a fresh vault, a copy of the default guardrails, their own hidden words and document policy.
 * Nothing a guest does reaches the organisation's vault, rules or users, and a guest never sees
 * them. Sandboxes expire after a day without use and are dropped on restart.
 *
 * Every action costs a little of the budget (SWAPARANG_GUEST_* settings): a chat on the server's local
 * model a fixed amount, a chat on the guest's own AI service by its token use, tests and uploads a
 * small fixed amount. When the budget is used up the guest is asked to sign in. A per-address daily
 * cap keeps a cleared cookie from starting over endlessly.
 *
 * A guest may bring their own AI service. Its address is typed by an anonymous visitor, so it must
 * be https on a public address: private, loopback, link-local and cloud metadata addresses are
 * refused when the name is resolved (also on every later connection, so DNS can't switch it to an
 * inner address), redirects are not followed, and the guest's own API key is required (the
 * server's keys are never used for a guest's service).
 */
import crypto from "node:crypto";
import dns from "node:dns";
import https from "node:https";
import net from "node:net";
import { AsyncLocalStorage } from "node:async_hooks";
import { SwaparangState } from "./cache.js";
import { DEFAULT_RULES, type GuardRule } from "./guardrails.js";
import { DEFAULT_DOC_POLICY, type DocPolicy } from "./documents.js";
import type { UserRules } from "./user-rules.js";
import type { TextModelSeeder } from "./text-model.js";

export const GUEST_COOKIE = "swaparang_guest";

export interface GuestPrices {
  budgetUsd: number;
  /** per chat on the server's own local model */
  localChatUsd: number;
  /** per million tokens on the guest's own AI service, when it reports use (else estimated from characters) */
  inputPerMUsd: number;
  outputPerMUsd: number;
  /** fixed costs of the other actions */
  testUsd: number;
  uploadUsd: number;
  ocrUsd: number;
  /** most a single address may spend in guest sandboxes per day */
  ipDailyUsd: number;
}

export function guestPricesFromEnv(env: NodeJS.ProcessEnv = process.env): GuestPrices {
  const n = (k: string, d: number) => {
    const v = Number(env[k]);
    return Number.isFinite(v) && v >= 0 ? v : d;
  };
  const budgetUsd = n("SWAPARANG_GUEST_BUDGET_USD", 15);
  return {
    budgetUsd,
    localChatUsd: n("SWAPARANG_GUEST_LOCAL_CHAT_USD", 0.25),
    inputPerMUsd: n("SWAPARANG_GUEST_INPUT_PER_M_USD", 3),
    outputPerMUsd: n("SWAPARANG_GUEST_OUTPUT_PER_M_USD", 15),
    testUsd: n("SWAPARANG_GUEST_TEST_USD", 0.02),
    uploadUsd: n("SWAPARANG_GUEST_UPLOAD_USD", 0.05),
    ocrUsd: n("SWAPARANG_GUEST_OCR_USD", 0.1),
    ipDailyUsd: n("SWAPARANG_GUEST_IP_DAILY_USD", budgetUsd * 2)
  };
}

/** guest mode is on unless SWAPARANG_GUEST=0 (and only where sign-in is on: without it everyone is the admin) */
export function guestModeFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return !/^(0|false|off|no)$/i.test(env.SWAPARANG_GUEST?.trim() ?? "");
}

/** Cloudflare Turnstile in front of new guest sandboxes, when both keys are set. */
export interface TurnstileConfig {
  siteKey: string;
  secret: string;
  /** checks a token; defaults to Cloudflare's siteverify (tests pass their own) */
  verify?: (token: string, ip: string) => Promise<boolean>;
}

export function turnstileFromEnv(env: NodeJS.ProcessEnv = process.env): TurnstileConfig | undefined {
  const siteKey = env.SWAPARANG_TURNSTILE_SITE_KEY?.trim();
  const secret = env.SWAPARANG_TURNSTILE_SECRET?.trim();
  return siteKey && secret ? { siteKey, secret } : undefined;
}

const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/** Ask Cloudflare whether a Turnstile token is genuine. Tokens are single-use and expire after 5 minutes. */
export async function verifyTurnstile(cfg: TurnstileConfig, token: string, ip: string): Promise<boolean> {
  if (!token || token.length > 2048) return false;
  if (cfg.verify) return cfg.verify(token, ip);
  try {
    const body = new URLSearchParams({ secret: cfg.secret, response: token });
    if (ip && ip !== "unknown") body.set("remoteip", ip);
    const r = await fetch(SITEVERIFY, { method: "POST", body, signal: AbortSignal.timeout(10_000) });
    const j = (await r.json()) as { success?: boolean };
    return j.success === true;
  } catch {
    return false;
  }
}

export interface GuestSession {
  id: string;
  state: SwaparangState;
  guardRules: GuardRule[];
  docPolicy: DocPolicy;
  words?: UserRules;
  /** seeder built from this guest's hidden words (rebuilt when they change) */
  seeder?: TextModelSeeder;
  /** datasets this guest uploaded: the only ones they may use */
  datasets: Set<string>;
  spentUsd: number;
  actions: number;
  created: number;
  lastSeen: number;
  ip: string;
}

export interface GuestUsage {
  budgetUsd: number;
  spentUsd: number;
  leftUsd: number;
  actions: number;
  /** the budget is used up: sign in to go on */
  exhausted: boolean;
}

const round = (x: number) => Math.round(x * 10000) / 10000;

export class GuestStore {
  private sessions = new Map<string, GuestSession>();
  private byIp = new Map<string, { day: string; spent: number; created: number }>();

  constructor(
    readonly prices: GuestPrices,
    private opts: { maxSessions?: number; idleMs?: number; maxNewPerIpPerDay?: number; now?: () => number } = {}
  ) {}

  private now() {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private day() {
    return new Date(this.now()).toISOString().slice(0, 10);
  }

  private ipEntry(ip: string) {
    const day = this.day();
    let e = this.byIp.get(ip);
    if (!e || e.day !== day) {
      e = { day, spent: 0, created: 0 };
      this.byIp.set(ip, e);
    }
    return e;
  }

  private sweep() {
    const idle = this.opts.idleMs ?? 24 * 3600_000;
    const now = this.now();
    for (const [id, s] of this.sessions) if (now - s.lastSeen > idle) this.sessions.delete(id);
    const max = this.opts.maxSessions ?? 2000;
    if (this.sessions.size >= max) {
      const oldest = [...this.sessions.values()].sort((a, b) => a.lastSeen - b.lastSeen);
      for (const s of oldest.slice(0, this.sessions.size - max + 1)) this.sessions.delete(s.id);
    }
    const today = this.day();
    for (const [ip, e] of this.byIp) if (e.day !== today) this.byIp.delete(ip);
  }

  get(id: string | undefined): GuestSession | undefined {
    if (!id) return undefined;
    const s = this.sessions.get(id);
    if (!s) return undefined;
    if (this.now() - s.lastSeen > (this.opts.idleMs ?? 24 * 3600_000)) {
      this.sessions.delete(id);
      return undefined;
    }
    s.lastSeen = this.now();
    return s;
  }

  /** a new sandbox, or undefined when this address already opened too many today */
  create(ip: string): GuestSession | undefined {
    this.sweep();
    const e = this.ipEntry(ip);
    if (e.created >= (this.opts.maxNewPerIpPerDay ?? 20)) return undefined;
    e.created++;
    const now = this.now();
    const s: GuestSession = {
      id: crypto.randomBytes(24).toString("base64url"),
      state: new SwaparangState({ salt: crypto.randomBytes(16).toString("hex") }),
      guardRules: structuredClone(DEFAULT_RULES),
      docPolicy: structuredClone(DEFAULT_DOC_POLICY),
      datasets: new Set(),
      spentUsd: 0,
      actions: 0,
      created: now,
      lastSeen: now,
      ip
    };
    this.sessions.set(s.id, s);
    return s;
  }

  /** start the sandbox over: new vault, default guardrails and policy, no hidden words (budget kept) */
  reset(s: GuestSession) {
    s.state = new SwaparangState({ salt: crypto.randomBytes(16).toString("hex") });
    s.guardRules = structuredClone(DEFAULT_RULES);
    s.docPolicy = structuredClone(DEFAULT_DOC_POLICY);
    s.words = undefined;
    s.seeder = undefined;
    s.datasets.clear();
  }

  /** dollars left for this guest, also counting what their address spent today */
  left(s: GuestSession): number {
    const own = this.prices.budgetUsd - s.spentUsd;
    const ip = this.prices.ipDailyUsd - this.ipEntry(s.ip).spent;
    return round(Math.max(0, Math.min(own, ip)));
  }

  usage(s: GuestSession): GuestUsage {
    const leftUsd = this.left(s);
    return { budgetUsd: this.prices.budgetUsd, spentUsd: round(s.spentUsd), leftUsd, actions: s.actions, exhausted: leftUsd <= 0 };
  }

  charge(s: GuestSession, usd: number) {
    const c = Math.max(0, usd);
    s.spentUsd = round(s.spentUsd + c);
    s.actions++;
    const e = this.ipEntry(s.ip);
    e.spent = round(e.spent + c);
  }

  /** what a chat cost: a fixed amount on the server's model, by tokens on the guest's own service */
  chatCost(onServerModel: boolean, usage: Record<string, unknown> | undefined, sentChars: number, replyChars: number): number {
    if (onServerModel) return this.prices.localChatUsd;
    const num = (k: string) => (typeof usage?.[k] === "number" ? (usage[k] as number) : undefined);
    const input = num("prompt_tokens") ?? num("input_tokens") ?? Math.ceil(sentChars / 4);
    const output = num("completion_tokens") ?? num("output_tokens") ?? Math.ceil(replyChars / 4);
    return round((input * this.prices.inputPerMUsd + output * this.prices.outputPerMUsd) / 1_000_000);
  }

  get size() {
    return this.sessions.size;
  }
}

// ---------------------------------------------------------------------------------------------
// The guest's own AI service: public https addresses only, checked on every connection
// ---------------------------------------------------------------------------------------------

/** an address no guest may reach: private, loopback, link-local (cloud metadata), shared, multicast... */
export function isBlockedIp(ip: string): boolean {
  const v = net.isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || // shared address space (CGNAT)
      (a === 169 && b === 254) || // link-local, cloud metadata
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) || // 192.0.0.0/24 and 192.0.2.0/24
      (a === 198 && (b === 18 || b === 19)) || // benchmarking
      (a === 198 && b === 51) || (a === 203 && b === 0) // documentation ranges
    );
  }
  if (v === 6) {
    const x = ip.toLowerCase();
    const mapped = x.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isBlockedIp(mapped[1]);
    return x === "::" || x === "::1" || /^f[cd]/.test(x) || /^fe[89ab]/.test(x) || /^ff/.test(x) || x.startsWith("64:ff9b:") || x.startsWith("2001:db8");
  }
  return true;
}

/** why a guest's service address is refused, or null when it may be used (the name is checked again on connect) */
export function guestEndpointError(raw: string | undefined): string | null {
  if (!raw?.trim()) return null;
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return "The service address isn't a valid URL.";
  }
  if (u.protocol !== "https:") return "Guest services must use https.";
  if (u.username || u.password) return "Put the API key in its own box, not in the address.";
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host) ? isBlockedIp(host) : /^(localhost|.*\.localhost|.*\.local|.*\.internal|metadata(\..*)?)$/i.test(host) || !host.includes(".")) {
    return "That address is private or local. Guests can only use a public AI service.";
  }
  return null;
}

const lookupPublic: net.LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...(options as dns.LookupOptions), all: true }, (err, addresses) => {
    if (err) return (callback as (e: Error | null, a: string, f: number) => void)(err, "", 0);
    const list = addresses as dns.LookupAddress[];
    const bad = list.find((a) => isBlockedIp(a.address));
    if (bad || !list.length) {
      const e = Object.assign(new Error(`${hostname} resolves to a private address, which guests can't reach.`), { code: "EGUESTBLOCKED" });
      return (callback as (e: Error | null, a: string, f: number) => void)(e, "", 0);
    }
    if ((options as dns.LookupOptions)?.all) return (callback as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, list);
    (callback as (e: Error | null, a: string, f: number) => void)(null, list[0].address, list[0].family);
  });
};

/** fetch for a guest's service: https only, public addresses on every connection, no redirects */
export async function guardedFetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(typeof input === "string" || input instanceof URL ? input.toString() : input.url);
  const why = guestEndpointError(url.toString());
  if (why) throw new Error(why);
  const headers: Record<string, string> = {};
  new Headers(init.headers ?? {}).forEach((v, k) => (headers[k] = v));
  const body = init.body == null ? undefined : typeof init.body === "string" ? init.body : Buffer.from(await new Response(init.body).arrayBuffer());
  return new Promise<Response>((resolve, reject) => {
    const req = https.request(
      url,
      { method: init.method ?? "GET", headers, lookup: lookupPublic, timeout: 120_000, signal: init.signal ?? undefined },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > 8 * 1024 * 1024) req.destroy(new Error("The service's reply is over 8 MB."));
          else chunks.push(c);
        });
        res.on("end", () => {
          const status = res.statusCode ?? 502;
          if (status >= 300 && status < 400) return reject(new Error(`The service answered with a redirect (${status}); guests' requests don't follow redirects.`));
          const h = new Headers();
          for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) h.set(k, Array.isArray(v) ? v.join(", ") : String(v));
          resolve(new Response(status === 204 || status === 304 ? null : Buffer.concat(chunks), { status, headers: h }));
        });
        res.on("error", reject);
      }
    );
    req.on("timeout", () => req.destroy(new Error("The service took too long to answer.")));
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/**
 * While a guest's request runs, fetches to that guest's own service go through guardedFetch;
 * Swaparang's own calls (local models, OCR) are untouched. Installed once.
 */
const guestContext = new AsyncLocalStorage<{ origins: Set<string> }>();
let installed = false;
export function runWithGuestService<T>(serviceUrls: Array<string | undefined>, fn: () => Promise<T>): Promise<T> {
  if (!installed) {
    installed = true;
    const realFetch = globalThis.fetch;
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const ctx = guestContext.getStore();
      if (ctx?.origins.size) {
        const u = new URL(typeof input === "string" || input instanceof URL ? input.toString() : input.url);
        if (ctx.origins.has(u.origin)) return guardedFetch(input, init);
      }
      return realFetch(input as Parameters<typeof fetch>[0], init);
    }) as typeof fetch;
  }
  const origins = new Set<string>();
  for (const raw of serviceUrls) {
    if (!raw) continue;
    try {
      origins.add(new URL(raw).origin);
    } catch {
      /* refused earlier */
    }
  }
  return guestContext.run({ origins }, fn);
}
