// SPDX-License-Identifier: AGPL-3.0-only
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Gateway store: upstream connections (where requests really go, with the real API key encrypted at
 * rest) and internal keys (what apps use to call the gateway; only a hash is stored).
 *
 * - Admins add organisation connections every user may route through.
 * - Any user adds personal connections (their own OpenAI/Anthropic/OpenRouter key, a custom
 *   OpenAI-compatible endpoint, or the local LM Studio) that only they can use.
 * - Each internal key belongs to one user and routes to one connection the user may use.
 */

export type ConnectionKind = "lmstudio" | "openai" | "anthropic" | "custom";
export const CONNECTION_KINDS: ConnectionKind[] = ["lmstudio", "openai", "anthropic", "custom"];

/** OpenAI-compatible base URLs; Anthropic serves an OpenAI-compatible API at /v1 too */
export const DEFAULT_BASE_URL: Record<Exclude<ConnectionKind, "custom" | "lmstudio">, string> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1"
};

export interface Connection {
  id: string;
  /** "org" = shared by the admin; otherwise the user id that owns it */
  owner: string;
  name: string;
  kind: ConnectionKind;
  baseUrl: string;
  /** model used when a request names none (or "default") */
  defaultModel: string;
  /** AES-256-GCM ciphertext of the upstream API key ("" when the endpoint needs none) */
  apiKeyEnc: string;
  /** last 4 characters, for display only */
  apiKeyHint: string;
  createdAt: string;
}

export interface PublicConnection extends Omit<Connection, "apiKeyEnc"> {
  hasApiKey: boolean;
  scope: "org" | "personal";
}

export interface InternalKey {
  id: string;
  owner: string;
  name: string;
  connectionId: string;
  /** sha256 of the full key */
  hash: string;
  /** first characters, for telling keys apart in the list */
  prefix: string;
  /** let image parts through uncloaked (off by default: images can't be pseudonymised) */
  allowImages: boolean;
  /** requests per minute */
  rateLimit: number;
  createdAt: string;
  lastUsedAt?: string;
  requests: number;
  /** calls per calendar month (chat requests + MCP tool calls); 0 = unlimited */
  monthlyQuota?: number;
  /** usage by month ("2026-12"), kept for the last 6 months */
  usage?: Record<string, KeyUsage>;
}

export interface KeyUsage {
  chat: number;
  mcp: number;
  /** personal values cloaked */
  values: number;
  /** request bytes received */
  bytes: number;
}

export type PublicKey = Omit<InternalKey, "hash">;

export const monthOf = (d = new Date()) => d.toISOString().slice(0, 7);

const KEY_PREFIX = "swp_";
/** Keys made before the rename start with ck_ and stay valid */
export const isGatewayKey = (s: string) => s.startsWith(KEY_PREFIX) || s.startsWith("ck_");
const MAX_CONNECTIONS = 200;
const MAX_KEYS = 500;

function sha256(s: string): string {
  return crypto.createHash("sha256").update(s).digest("hex");
}

function newId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(6).toString("hex")}`;
}

function cleanText(v: unknown, field: string, max: number, required = true): string {
  const s = typeof v === "string" ? v.trim() : "";
  if (required && !s) throw new Error(`${field} is required.`);
  if (s.length > max) throw new Error(`${field} must be at most ${max} characters.`);
  return s;
}

export function validateBaseUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("Base URL must be a full URL, e.g. https://openrouter.ai/api/v1");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("Base URL must start with http:// or https://");
  if (u.username || u.password) throw new Error("Put the API key in the API key field, not in the URL.");
  return u.toString().replace(/\/+$/, "").replace(/\/chat\/completions$/, "");
}

export class GatewayStore {
  private connections: Connection[] = [];
  private keys: InternalKey[] = [];
  /** usage per person and month: outlives their keys, so revoking a key and making a new one doesn't reset it */
  private owners: Record<string, Record<string, KeyUsage>> = {};
  private readonly secret: Buffer;
  private dirty = false;
  private flushTimer?: NodeJS.Timeout;

  /** quota for keys that non-admin users create (0 = unlimited); admins set any quota */
  public defaultQuota = Math.max(0, Number(process.env.SWAPARANG_DEFAULT_MONTHLY_QUOTA) || 0);

  constructor(private filePath?: string, secret = process.env.SWAPARANG_GATEWAY_SECRET) {
    this.secret = GatewayStore.loadSecret(filePath, secret);
    if (filePath && fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as { connections?: Connection[]; keys?: InternalKey[]; owners?: Record<string, Record<string, KeyUsage>> };
        this.owners = parsed.owners && typeof parsed.owners === "object" ? parsed.owners : {};
        this.connections = (parsed.connections ?? []).filter((c) => c && c.id && c.owner && CONNECTION_KINDS.includes(c.kind));
        this.keys = (parsed.keys ?? []).filter((k) => k && k.id && k.owner && /^[0-9a-f]{64}$/.test(k.hash));
      } catch (err) {
        throw new Error(`Could not read gateway file ${filePath}: ${(err as Error).message}`);
      }
    }
  }

  /** Key for the upstream API keys: SWAPARANG_GATEWAY_SECRET, else a random key file next to the store */
  private static loadSecret(filePath: string | undefined, secret: string | undefined): Buffer {
    if (secret && secret.length >= 16) return crypto.scryptSync(secret, "cloak-gateway-v1", 32);
    if (secret) throw new Error("SWAPARANG_GATEWAY_SECRET must be at least 16 characters.");
    if (!filePath) return crypto.randomBytes(32);
    const keyFile = path.join(path.dirname(filePath), "gateway.key");
    if (fs.existsSync(keyFile)) {
      const buf = Buffer.from(fs.readFileSync(keyFile, "utf8").trim(), "hex");
      if (buf.length !== 32) throw new Error(`${keyFile} is not a 32-byte hex key.`);
      return buf;
    }
    fs.mkdirSync(path.dirname(keyFile), { recursive: true });
    const buf = crypto.randomBytes(32);
    fs.writeFileSync(keyFile, buf.toString("hex"), { mode: 0o600 });
    return buf;
  }

  get persisted(): boolean {
    return !!this.filePath;
  }

  private encrypt(plain: string): string {
    if (!plain) return "";
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv("aes-256-gcm", this.secret, iv);
    const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return `v1:${iv.toString("base64")}:${c.getAuthTag().toString("base64")}:${body.toString("base64")}`;
  }

  private decrypt(enc: string): string {
    if (!enc) return "";
    const [v, iv, tag, body] = enc.split(":");
    if (v !== "v1" || !iv || !tag || !body) throw new Error("Stored API key is unreadable.");
    const d = crypto.createDecipheriv("aes-256-gcm", this.secret, Buffer.from(iv, "base64"));
    d.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([d.update(Buffer.from(body, "base64")), d.final()]).toString("utf8");
  }

  // ---------- connections ----------

  /** Connections this user may route through: organisation ones plus their own */
  usableConnections(userId: string): Connection[] {
    return this.connections.filter((c) => c.owner === "org" || c.owner === userId);
  }

  publicConnection(c: Connection): PublicConnection {
    const { apiKeyEnc, ...rest } = c;
    return { ...rest, hasApiKey: !!apiKeyEnc, scope: c.owner === "org" ? "org" : "personal" };
  }

  /** Admins see every connection; users see organisation ones and their own */
  listConnections(user: { id: string; role: string }): PublicConnection[] {
    const list = user.role === "admin" ? this.connections : this.usableConnections(user.id);
    return list.map((c) => this.publicConnection(c));
  }

  getConnection(id: string): Connection | undefined {
    return this.connections.find((c) => c.id === id);
  }

  addConnection(user: { id: string; role: string }, input: Record<string, unknown>): PublicConnection {
    const kind = input.kind as ConnectionKind;
    if (!CONNECTION_KINDS.includes(kind)) throw new Error(`Type must be one of ${CONNECTION_KINDS.join(", ")}.`);
    const scope = input.scope === "org" ? "org" : "personal";
    if (scope === "org" && user.role !== "admin") throw new Error("Only an admin can add organisation connections.");
    const name = cleanText(input.name, "Name", 60);
    const rawBase = cleanText(input.baseUrl, "Base URL", 300, false);
    let baseUrl: string;
    if (kind === "custom") baseUrl = validateBaseUrl(cleanText(input.baseUrl, "Base URL", 300));
    else if (kind === "lmstudio") baseUrl = rawBase ? validateBaseUrl(rawBase) : "";
    else baseUrl = rawBase ? validateBaseUrl(rawBase) : DEFAULT_BASE_URL[kind];
    const apiKey = cleanText(input.apiKey, "API key", 500, false);
    if ((kind === "openai" || kind === "anthropic") && !apiKey) throw new Error("This connection type needs an API key.");
    if (/\s/.test(apiKey)) throw new Error("API key must not contain spaces.");
    const defaultModel = cleanText(input.defaultModel, "Default model", 120, kind !== "lmstudio");
    if (this.connections.length >= MAX_CONNECTIONS) throw new Error(`At most ${MAX_CONNECTIONS} connections.`);
    const conn: Connection = {
      id: newId("con"),
      owner: scope === "org" ? "org" : user.id,
      name,
      kind,
      baseUrl,
      defaultModel,
      apiKeyEnc: this.encrypt(apiKey),
      apiKeyHint: apiKey ? apiKey.slice(-4) : "",
      createdAt: new Date().toISOString()
    };
    this.connections.push(conn);
    this.persist();
    return this.publicConnection(conn);
  }

  /** Owner deletes their own; admins delete any. Keys routed through it stop working. */
  deleteConnection(user: { id: string; role: string }, id: string): void {
    const c = this.getConnection(id);
    if (!c || (user.role !== "admin" && c.owner !== user.id)) throw new Error("Connection not found.");
    this.connections = this.connections.filter((x) => x.id !== id);
    this.keys = this.keys.filter((k) => k.connectionId !== id);
    this.persist();
  }

  /** Change the model a connection uses when a request names none; keys routed through it keep working */
  setDefaultModel(user: { id: string; role: string }, id: string, model: unknown): PublicConnection {
    const c = this.getConnection(id);
    if (!c || (user.role !== "admin" && c.owner !== user.id)) throw new Error("Connection not found.");
    c.defaultModel = cleanText(model, "Default model", 120);
    this.persist();
    return this.publicConnection(c);
  }

  /** Real upstream key, for the outbound call only. Never return this to a client. */
  upstreamApiKey(c: Connection): string {
    return this.decrypt(c.apiKeyEnc);
  }

  // ---------- internal keys ----------

  listKeys(user: { id: string; role: string }): PublicKey[] {
    return this.keys.filter((k) => user.role === "admin" || k.owner === user.id).map(({ hash: _h, ...k }) => k);
  }

  /** Returns the full key once; only its hash is kept */
  createKey(user: { id: string; role: string }, input: Record<string, unknown>): { key: PublicKey; secret: string } {
    const name = cleanText(input.name, "Name", 60);
    const connectionId = cleanText(input.connectionId, "Connection", 40);
    if (!this.usableConnections(user.id).some((c) => c.id === connectionId)) throw new Error("Pick a connection you can use.");
    const rate = Number(input.rateLimit ?? 60);
    if (!Number.isInteger(rate) || rate < 1 || rate > 10_000) throw new Error("Rate limit must be 1-10000 requests per minute.");
    if (this.keys.length >= MAX_KEYS) throw new Error(`At most ${MAX_KEYS} keys.`);
    const secret = `${KEY_PREFIX}${crypto.randomBytes(32).toString("base64url")}`;
    const key: InternalKey = {
      id: newId("key"),
      owner: user.id,
      name,
      connectionId,
      hash: sha256(secret),
      prefix: secret.slice(0, 10),
      // Images go out uncloaked, so only an admin may allow them
      allowImages: input.allowImages === true && user.role === "admin",
      rateLimit: rate,
      createdAt: new Date().toISOString(),
      requests: 0,
      monthlyQuota: this.quotaFor(user, input.monthlyQuota)
    };
    this.keys.push(key);
    this.persist();
    const { hash: _h, ...pub } = key;
    return { key: pub, secret };
  }

  /** Non-admins get at most the default quota; admins choose freely */
  private quotaFor(user: { role: string }, requested: unknown): number {
    const q = requested === undefined || requested === null || requested === "" ? NaN : Number(requested);
    if (!Number.isNaN(q) && (!Number.isInteger(q) || q < 0 || q > 100_000_000)) throw new Error("Monthly quota must be a whole number (0 = unlimited).");
    if (user.role === "admin") return Number.isNaN(q) ? this.defaultQuota : q;
    if (this.defaultQuota === 0) return Number.isNaN(q) ? 0 : q;
    return Number.isNaN(q) || q === 0 ? this.defaultQuota : Math.min(q, this.defaultQuota);
  }

  setQuota(user: { id: string; role: string }, id: string, quota: unknown): PublicKey {
    if (user.role !== "admin") throw new Error("Only an admin can change quotas.");
    const k = this.keys.find((x) => x.id === id);
    if (!k) throw new Error("Key not found.");
    k.monthlyQuota = this.quotaFor(user, quota);
    this.persist();
    const { hash: _h, ...pub } = k;
    return pub;
  }

  usageOf(k: InternalKey, month = monthOf()): KeyUsage {
    return { chat: 0, mcp: 0, values: 0, bytes: 0, ...(k.usage?.[month] ?? {}) };
  }

  /** Calls left this month, or Infinity */
  quotaLeft(k: InternalKey): number {
    if (!k.monthlyQuota) return Infinity;
    const u = this.usageOf(k);
    return Math.max(0, k.monthlyQuota - u.chat - u.mcp);
  }

  /** Count one metered call (saved lazily with the other counters) */
  meter(k: InternalKey, kind: "chat" | "mcp", values = 0, bytes = 0): void {
    const month = monthOf();
    k.usage ??= {};
    const u = (k.usage[month] ??= { chat: 0, mcp: 0, values: 0, bytes: 0 });
    u[kind] += 1;
    u.values += Math.max(0, values);
    u.bytes += Math.max(0, bytes);
    const months = Object.keys(k.usage).sort();
    for (const old of months.slice(0, Math.max(0, months.length - 6))) delete k.usage[old];
    const per = (this.owners[k.owner] ??= {});
    const o = (per[month] ??= { chat: 0, mcp: 0, values: 0, bytes: 0 });
    o[kind] += 1;
    o.values += Math.max(0, values);
    o.bytes += Math.max(0, bytes);
    const om = Object.keys(per).sort();
    for (const old of om.slice(0, Math.max(0, om.length - 6))) delete per[old];
    this.touchKey(k, false);
  }

  /** A person's usage this month (or another), across every key they had */
  ownerUsage(owner: string, month = monthOf()): KeyUsage {
    const u = this.owners[owner]?.[month];
    return u ? { ...u } : { chat: 0, mcp: 0, values: 0, bytes: 0 };
  }

  /** Calls a person has left this month under a limit (Infinity when limit is 0 or unset) */
  ownerLeft(owner: string, limit: number | undefined): number {
    if (!limit) return Infinity;
    const u = this.ownerUsage(owner);
    return Math.max(0, limit - u.chat - u.mcp);
  }

  /** First-boot connection to bundled models (e.g. Ollama on the same host), shared with everyone */
  ensureOrgConnection(input: { name: string; kind: ConnectionKind; baseUrl: string; defaultModel: string; apiKey?: string }): PublicConnection {
    const baseUrl = validateBaseUrl(input.baseUrl);
    const existing = this.connections.find((c) => c.owner === "org" && c.baseUrl === baseUrl && c.defaultModel === input.defaultModel);
    if (existing) return this.publicConnection(existing);
    return this.addConnection({ id: "bootstrap", role: "admin" }, { ...input, baseUrl, scope: "org" });
  }

  revokeKey(user: { id: string; role: string }, id: string): void {
    const k = this.keys.find((x) => x.id === id);
    if (!k || (user.role !== "admin" && k.owner !== user.id)) throw new Error("Key not found.");
    this.keys = this.keys.filter((x) => x.id !== id);
    this.persist();
  }

  /** Remove everything a deleted user owned */
  deleteUser(userId: string): void {
    const before = this.connections.length + this.keys.length;
    const gone = new Set(this.connections.filter((c) => c.owner === userId).map((c) => c.id));
    this.connections = this.connections.filter((c) => c.owner !== userId);
    this.keys = this.keys.filter((k) => k.owner !== userId && !gone.has(k.connectionId));
    const had = userId in this.owners;
    delete this.owners[userId];
    if (had || this.connections.length + this.keys.length !== before) this.persist();
  }

  /** Look up a presented key (constant-time compare on the hash) */
  verifyKey(secret: string): InternalKey | undefined {
    if (!isGatewayKey(secret) || secret.length > 100) return undefined;
    const h = Buffer.from(sha256(secret), "hex");
    return this.keys.find((k) => crypto.timingSafeEqual(Buffer.from(k.hash, "hex"), h));
  }

  /** The current record for a key id (undefined once revoked) */
  verifyKeyById(id: string): InternalKey | undefined {
    return this.keys.find((k) => k.id === id);
  }

  /** Usage counters are saved lazily so a busy key doesn't rewrite the file on every request */
  touchKey(k: InternalKey, countRequest = true): void {
    if (countRequest) k.requests += 1;
    k.lastUsedAt = new Date().toISOString();
    this.dirty = true;
    if (!this.flushTimer && this.filePath) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined;
        if (this.dirty) this.persist();
      }, 5000);
      this.flushTimer.unref?.();
    }
  }

  /** Write pending usage counters now (called on shutdown so the last seconds of metering are not lost) */
  flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.dirty) this.persist();
  }

  private persist() {
    this.dirty = false;
    if (!this.filePath) return;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, connections: this.connections, keys: this.keys, owners: this.owners }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }
}
