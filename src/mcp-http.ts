// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Express, Request, Response } from "express";
import multer from "multer";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { LoginThrottle } from "./auth.js";
import type { SwaparangState } from "./cache.js";
import type { ColumnClassifier } from "./column-model.js";
import type { TextModelSeeder } from "./text-model.js";
import type { GatewayStore, InternalKey } from "./gateway-store.js";
import type { GuardRule } from "./guardrails.js";
import { createSwaparangMcpServer, jsonlAudit, type AuditRecord, type SwaparangMcpOptions } from "./mcp.js";
import type { SchemaStore } from "./schema-store.js";
import { trimTrailingSlashes } from "./text-util.js";

/**
 * Swaparang's MCP server over HTTPS (Streamable HTTP) for remote agents, authenticated with the same
 * internal keys as the gateway (Authorization: Bearer swp_...). Each key owner gets their own vault
 * (shared with the gateway, so fakes match across both), file workspace and remembered column
 * decisions. Every tool call is metered against the key's monthly quota and per-minute rate limit.
 *
 * Files reach the workspace through /v1/workspace/files (upload, list, download results written by
 * reveal_to_file, delete), with the same key.
 */

export interface McpHttpDeps {
  store: GatewayStore;
  vaultFor: (owner: string) => SwaparangState;
  rulesFor: (owner: string) => GuardRule[];
  ownerExists: (owner: string) => boolean;
  workspaceDir: (owner: string) => string;
  schemaStoreFor: (owner: string) => SchemaStore;
  classifier?: ColumnClassifier;
  /** local text / decision model for typed text (adds to the rules before cloaking) */
  textModel?: TextModelSeeder;
  /** Always-hide words and patterns over every spreadsheet cell */
  tableSeeder?: SwaparangMcpOptions["tableSeeder"];
  /** value-free audit log (JSON lines) */
  auditFile?: string;
  version: string;
  /** public address for the sign-in hint (default SWAPARANG_PUBLIC_URL, else the request's Host) */
  publicUrl?: string;
  /** a person's monthly allowance across their keys (see gateway.ts) */
  ownerAllowance?: (owner: string) => { left: number; limit: number };
  /** fair share: requests per person checked at once */
  ownerGate?: import("./owner-gate.js").OwnerGate;
  /** bytes per owner workspace (default 500 MB) */
  workspaceQuota?: number;
  /** idle MCP sessions are closed after this many ms (default 30 min) */
  idleMs?: number;
  /** open sessions per key (default 20) and in total (default 1000), so one key can't exhaust memory */
  maxSessionsPerKey?: number;
  maxSessions?: number;
}

class HttpError extends Error {
  constructor(public status: number, message: string, public code = -32001) {
    super(message);
  }
}

const MAX_UPLOAD = 50 * 1024 * 1024;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,119}$/;

export function mountMcpHttp(app: Express, deps: McpHttpDeps): { sessions: () => number; close: () => Promise<void> } {
  const { store } = deps;
  const sessions = new Map<string, { transport: StreamableHTTPServerTransport; keyId: string; lastSeen: number }>();
  const throttle = new LoginThrottle();
  const windows = new Map<string, number[]>();
  const auditSink = deps.auditFile ? jsonlAudit(deps.auditFile) : undefined;
  const quota = deps.workspaceQuota ?? 500 * 1024 * 1024;

  const keyFrom = (req: Request): InternalKey => {
    const ip = req.ip ?? req.socket.remoteAddress ?? "?";
    const wait = throttle.lockedFor(`mcp:${ip}`);
    if (wait > 0) throw new HttpError(429, `Too many bad keys. Try again in ${wait} s.`);
    const auth = String(req.headers.authorization ?? "");
    const presented = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : String(req.headers["x-api-key"] ?? "").trim();
    const key = presented ? store.verifyKey(presented) : undefined;
    if (!key || !deps.ownerExists(key.owner)) {
      throttle.fail(`mcp:${ip}`);
      throw new HttpError(401, "Invalid Swaparang key. Create one on the Gateway card and send it as Authorization: Bearer swp_...");
    }
    throttle.succeed(`mcp:${ip}`);
    return key;
  };

  /** Rate limit and monthly quota, checked for each tool call */
  const allowCall = (key: InternalKey) => {
    if (store.quotaLeft(key) <= 0) throw new HttpError(429, `Monthly quota of ${key.monthlyQuota} calls used for this key. It resets on the 1st; an admin can raise it.`);
    const allowance = deps.ownerAllowance?.(key.owner);
    if (allowance && allowance.left <= 0) throw new HttpError(429, `Your monthly allowance of ${allowance.limit} calls is used. It resets on the 1st; ask the service's owner for more.`);
    const now = Date.now();
    const recent = (windows.get(key.id) ?? []).filter((t) => t > now - 60_000);
    if (recent.length >= key.rateLimit) throw new HttpError(429, `Rate limit: ${key.rateLimit} calls per minute for this key.`);
    recent.push(now);
    windows.set(key.id, recent);
    if (windows.size > 5000) windows.clear();
  };

  const workspaceOf = (owner: string) => {
    const dir = deps.workspaceDir(owner);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };

  const rpcError = (res: Response, err: HttpError, id: unknown = null) => {
    // 401 tells OAuth-capable clients (Claude.ai, ChatGPT, ...) where to sign in
    if (err.status === 401 && res.req) {
      const req = res.req as Request;
      const o = trimTrailingSlashes(deps.publicUrl || process.env.SWAPARANG_PUBLIC_URL || `${req.protocol}://${req.get("host")}`);
      res.setHeader("WWW-Authenticate", `Bearer realm="swaparang", resource_metadata="${o}/.well-known/oauth-protected-resource"`);
    }
    return res.status(err.status).json({ jsonrpc: "2.0", error: { code: err.code, message: err.message }, id });
  };

  const isToolCall = (body: unknown) =>
    (Array.isArray(body) ? body : [body]).some((m) => m && typeof m === "object" && (m as { method?: string }).method === "tools/call");

  const handle = async (req: Request, res: Response) => {
    let key: InternalKey;
    try {
      key = keyFrom(req);
      if (req.method === "POST" && isToolCall(req.body)) {
        allowCall(key);
        // fair share: a tool call runs the checks; wait for a turn among this person's calls
        if (deps.ownerGate) {
          let leave: () => void;
          try {
            leave = await deps.ownerGate.enter(key.owner);
          } catch (e) {
            throw new HttpError(429, (e as Error).message);
          }
          res.once("close", leave);
          res.once("finish", leave);
        }
      }
    } catch (err) {
      return rpcError(res, err as HttpError, (req.body as { id?: unknown })?.id ?? null);
    }
    const sid = req.headers["mcp-session-id"];
    if (typeof sid === "string" && sid) {
      const s = sessions.get(sid);
      if (!s) return rpcError(res, new HttpError(404, "Session expired. Reconnect.", -32000));
      if (s.keyId !== key.id) return rpcError(res, new HttpError(403, "This session belongs to another key."));
      s.lastSeen = Date.now();
      return s.transport.handleRequest(req, res, req.body);
    }
    if (req.method !== "POST" || !isInitializeRequest(req.body)) {
      return rpcError(res, new HttpError(400, "Start a session with an initialize request.", -32000));
    }
    const perKey = [...sessions.values()].filter((s) => s.keyId === key.id).length;
    if (perKey >= (deps.maxSessionsPerKey ?? 20)) return rpcError(res, new HttpError(429, `Too many open sessions for this key (${perKey}). Close unused clients or wait for idle ones to expire.`));
    if (sessions.size >= (deps.maxSessions ?? 1000)) return rpcError(res, new HttpError(503, "The server is at its session limit. Try again shortly."));
    const keyId = key.id;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, { transport, keyId, lastSeen: Date.now() });
      }
    });
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    const server = createSwaparangMcpServer({
      state: deps.vaultFor(key.owner),
      roots: [workspaceOf(key.owner)],
      rules: deps.rulesFor(key.owner),
      schemaStore: deps.schemaStoreFor(key.owner),
      classifier: deps.classifier,
      textModel: deps.textModel,
      tableSeeder: deps.tableSeeder,
      allowImages: key.allowImages,
      actor: key.owner,
      version: deps.version,
      audit: (rec: AuditRecord) => {
        const live = store.verifyKeyById(keyId);
        const values = Object.values(rec.protected).reduce((a, b) => a + b, 0);
        if (live) store.meter(live, "mcp", values, 0);
        auditSink?.({ ...rec, keyId } as AuditRecord);
      }
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  };

  app.post("/mcp", handle);
  app.get("/mcp", handle);
  app.delete("/mcp", handle);

  // ------------------------------------------------------------- workspace files

  const fileRoute = (fn: (key: InternalKey, dir: string, req: Request, res: Response) => void | Promise<void>) => async (req: Request, res: Response) => {
    try {
      const key = keyFrom(req);
      await fn(key, workspaceOf(key.owner), req, res);
    } catch (err) {
      const e = err instanceof HttpError ? err : new HttpError(400, (err as Error).message);
      res.status(e.status).json({ error: { message: e.message } });
    }
  };
  const safeName = (raw: unknown) => {
    const name = path.basename(String(raw ?? "")).trim();
    if (!SAFE_NAME.test(name)) throw new HttpError(400, "File names may use letters, digits, spaces and . _ ( ) - (up to 120 characters).");
    return name;
  };
  const listDir = (dir: string) =>
    fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => {
      const st = fs.statSync(path.join(dir, d.name));
      return { name: d.name, bytes: st.size, modified: st.mtime.toISOString() };
    });
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD, files: 1, fields: 0 } }).single("file");

  for (const prefix of ["/v1", "/openai/v1"]) {
    app.get(`${prefix}/workspace/files`, fileRoute((_k, dir, _req, res) => {
      const files = listDir(dir);
      res.json({ files, usedBytes: files.reduce((a, f) => a + f.bytes, 0), quotaBytes: quota });
    }));
    app.post(`${prefix}/workspace/files`, (req, res, next) => {
      upload(req, res, (err: unknown) => {
        if (err) return res.status(413).json({ error: { message: `Upload failed: ${(err as Error).message} (max ${MAX_UPLOAD / 1024 / 1024} MB)` } });
        next();
      });
    }, fileRoute((_k, dir, req, res) => {
      const file = (req as Request & { file?: { originalname: string; buffer: Buffer } }).file;
      if (!file) throw new HttpError(400, 'Send the file as multipart form field "file".');
      const name = safeName(req.query.name ?? file.originalname);
      const used = listDir(dir).filter((f) => f.name !== name).reduce((a, f) => a + f.bytes, 0);
      if (used + file.buffer.length > quota) throw new HttpError(413, `Workspace full (${Math.round(quota / 1024 / 1024)} MB). Delete files first.`);
      fs.writeFileSync(path.join(dir, name), file.buffer, { mode: 0o600 });
      res.json({ name, bytes: file.buffer.length });
    }));
    app.get(`${prefix}/workspace/files/:name`, fileRoute((_k, dir, req, res) => {
      const name = safeName(req.params.name);
      const p = path.join(dir, name);
      if (!fs.existsSync(p)) throw new HttpError(404, "No such file.");
      res.setHeader("cache-control", "no-store");
      res.download(p, name);
    }));
    app.delete(`${prefix}/workspace/files/:name`, fileRoute((_k, dir, req, res) => {
      const name = safeName(req.params.name);
      const p = path.join(dir, name);
      if (!fs.existsSync(p)) throw new HttpError(404, "No such file.");
      fs.unlinkSync(p);
      res.json({ ok: true });
    }));
  }

  const idleMs = deps.idleMs ?? 30 * 60_000;
  const sweeper = setInterval(() => {
    const cutoff = Date.now() - idleMs;
    for (const [id, s] of sessions) if (s.lastSeen < cutoff) void s.transport.close().catch(() => undefined).finally(() => sessions.delete(id));
  }, 60_000);
  sweeper.unref?.();

  return {
    sessions: () => sessions.size,
    close: async () => {
      clearInterval(sweeper);
      await Promise.all([...sessions.values()].map((s) => s.transport.close().catch(() => undefined)));
      sessions.clear();
    }
  };
}
