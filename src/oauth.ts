// SPDX-License-Identifier: AGPL-3.0-only
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express, { type Express, type Request, type Response } from "express";
import { LoginThrottle } from "./auth.js";
import { isGatewayKey, type GatewayStore } from "./gateway-store.js";
import { trimTrailingSlashes } from "./text-util.js";

/**
 * OAuth 2.1 authorization server for the remote MCP endpoint, so Swaparang can be added as a custom
 * connector in Claude.ai / Claude Desktop, ChatGPT and any MCP client that signs in with OAuth.
 *
 *   discovery     /.well-known/oauth-protected-resource, /.well-known/oauth-authorization-server
 *   registration  POST /oauth/register (dynamic client registration, RFC 7591)
 *   authorize     GET  /oauth/authorize -> Swaparang sign-in, then a consent screen (PKCE S256 required)
 *   token         POST /oauth/token (authorization_code, refresh_token with rotation)
 *   revoke        POST /oauth/revoke
 *
 * The access token IS a normal Swaparang key (swp_...) created for the signed-in user and named after the
 * client, so quotas, metering, audit and revocation (Gateway card) apply unchanged.
 */

export interface OAuthDeps {
  store: GatewayStore;
  /** the signed-in user for this browser request, if any */
  currentUser: (req: Request) => { id: string; username: string; role: string; mustChangePassword?: boolean } | undefined;
  /** clients + refresh tokens file (null = memory only) */
  filePath?: string;
  /** sign-in buttons for identity providers (Google, GitHub, OIDC), shown first on the sign-in page */
  ssoProviders?: Array<{ label: string; startPath: string }>;
  /** public origin override, e.g. https://swaparang.example.com (default: from the request) */
  publicUrl?: string;
}

interface Client {
  client_id: string;
  client_secret_hash?: string;
  client_name: string;
  redirect_uris: string[];
  token_endpoint_auth_method: "none" | "client_secret_post" | "client_secret_basic";
  created_at: string;
}
interface Code {
  clientId: string;
  redirectUri: string;
  challenge: string;
  userId: string;
  role: string;
  resource?: string;
  expires: number;
}
interface Refresh {
  hash: string;
  clientId: string;
  userId: string;
  role: string;
  keyId: string;
  created: string;
}

const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
const b64url = (buf: Buffer) => buf.toString("base64url");
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** https, loopback http, or a native app's custom scheme; never script or data URLs */
export function validRedirectUri(u: unknown): boolean {
  if (typeof u !== "string" || u.length > 500) return false;
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return false;
  }
  if (url.hash) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) && !["javascript:", "data:", "file:", "vbscript:", "blob:", "about:"].includes(url.protocol);
}

/**
 * A registered redirect matches exactly, or, for loopback http (native apps such as Claude Code),
 * with any port: RFC 8252 section 7.3 says the server must allow any port at request time.
 */
export function redirectMatches(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  try {
    const a = new URL(registered);
    const b = new URL(requested);
    const loop = (u: URL) => u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
    return loop(a) && loop(b) && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
  } catch {
    return false;
  }
}

export function mountOAuth(app: Express, deps: OAuthDeps): { origin: (req: Request) => string } {
  let clients: Record<string, Client> = {};
  let refreshes: Refresh[] = [];
  if (deps.filePath && fs.existsSync(deps.filePath)) {
    const parsed = JSON.parse(fs.readFileSync(deps.filePath, "utf8")) as { clients?: Record<string, Client>; refresh?: Refresh[] };
    clients = parsed.clients ?? {};
    refreshes = parsed.refresh ?? [];
  }
  const persist = () => {
    if (!deps.filePath) return;
    fs.mkdirSync(path.dirname(deps.filePath), { recursive: true });
    fs.writeFileSync(deps.filePath, JSON.stringify({ version: 1, clients, refresh: refreshes }, null, 2), { mode: 0o600 });
  };
  const codes = new Map<string, Code>();
  const throttle = new LoginThrottle();
  const form = express.urlencoded({ extended: false, limit: "20kb" });

  const origin = (req: Request) => trimTrailingSlashes(deps.publicUrl || process.env.SWAPARANG_PUBLIC_URL || `${req.protocol}://${req.get("host")}`);
  const oauthError = (res: Response, status: number, error: string, description: string) => res.status(status).json({ error, error_description: description });

  // ------------------------------------------------------------- discovery
  const protectedResource = (req: Request, res: Response) => {
    const o = origin(req);
    res.json({ resource: `${o}/mcp`, authorization_servers: [o], bearer_methods_supported: ["header"], scopes_supported: ["mcp"], resource_name: "Swaparang privacy layer" });
  };
  app.get("/.well-known/oauth-protected-resource", protectedResource);
  app.get("/.well-known/oauth-protected-resource/mcp", protectedResource);
  const authServer = (req: Request, res: Response) => {
    const o = origin(req);
    res.json({
      issuer: o,
      authorization_endpoint: `${o}/oauth/authorize`,
      token_endpoint: `${o}/oauth/token`,
      registration_endpoint: `${o}/oauth/register`,
      revocation_endpoint: `${o}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      scopes_supported: ["mcp"]
    });
  };
  app.get("/.well-known/oauth-authorization-server", authServer);
  app.get("/.well-known/openid-configuration", authServer);

  // ------------------------------------------------------------- registration
  app.post("/oauth/register", (req, res) => {
    const ip = req.ip ?? "?";
    if (throttle.lockedFor(`reg:${ip}`) > 0) return oauthError(res, 429, "slow_down", "Too many registrations. Try again shortly.");
    const b = (req.body ?? {}) as Record<string, unknown>;
    const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris : [];
    if (uris.length === 0 || uris.length > 10 || !uris.every(validRedirectUri)) {
      throttle.fail(`reg:${ip}`);
      return oauthError(res, 400, "invalid_redirect_uri", "redirect_uris must be https, loopback http, or an app's custom scheme.");
    }
    if (Object.keys(clients).length >= 2000) return oauthError(res, 400, "invalid_client_metadata", "Client limit reached.");
    const method = b.token_endpoint_auth_method === "client_secret_post" || b.token_endpoint_auth_method === "client_secret_basic" ? b.token_endpoint_auth_method : "none";
    const client: Client = {
      client_id: `swaparang_client_${crypto.randomBytes(12).toString("hex")}`,
      client_name: String(b.client_name ?? "MCP client").replace(/[\u0000-\u001f]/g, "").slice(0, 80) || "MCP client",
      redirect_uris: uris as string[],
      token_endpoint_auth_method: method,
      created_at: new Date().toISOString()
    };
    let secret: string | undefined;
    if (method !== "none") {
      secret = b64url(crypto.randomBytes(32));
      client.client_secret_hash = sha256(secret);
    }
    clients[client.client_id] = client;
    persist();
    res.status(201).json({
      client_id: client.client_id,
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: client.client_name,
      redirect_uris: client.redirect_uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: method
    });
  });

  // ------------------------------------------------------------- authorize (browser)
  const page = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font:15px/1.5 system-ui,sans-serif;background:#0d1117;color:#e6edf3;display:grid;place-items:center;min-height:100vh;margin:0;padding:16px}
.card{max-width:420px;width:100%;background:#161b22;border:1px solid #30363d;border-radius:12px;padding:24px}
h1{font-size:18px;margin:0 0 12px}p{color:#9da7b3;margin:8px 0}label{display:block;margin:12px 0 4px;font-size:13px}
input{width:100%;box-sizing:border-box;padding:9px 10px;border-radius:8px;border:1px solid #30363d;background:#0d1117;color:#e6edf3}
.row{display:flex;gap:8px;margin-top:18px}button,.btn{flex:1;padding:10px;border-radius:8px;border:1px solid #30363d;background:#21262d;color:#e6edf3;font:inherit;cursor:pointer}
button.primary{background:#238636;border-color:#2ea043}.err{color:#f85149;min-height:1.4em}code{color:#e6edf3}.legal{margin-top:16px;font-size:12px;text-align:center}.legal a{color:#9da7b3}</style></head><body><div class="card">${body}<p class="legal"><a href="/privacy" target="_blank" rel="noopener">Privacy</a> · <a href="/terms" target="_blank" rel="noopener">Terms</a></p></div></body></html>`;

  const authorizeParams = (q: Record<string, unknown>) => {
    const client = clients[String(q.client_id ?? "")];
    if (!client) return { ok: false as const, error: "Unknown client. Add the connector again so it can register." };
    const redirectUri = String(q.redirect_uri ?? "");
    if (!client.redirect_uris.some((r) => redirectMatches(r, redirectUri))) return { ok: false as const, error: "This redirect address isn't registered for the client." };
    if (q.response_type !== "code") return { ok: false as const, error: "Only the authorization code flow is supported." };
    if (q.code_challenge_method !== "S256" || typeof q.code_challenge !== "string" || q.code_challenge.length < 43) return { ok: false as const, error: "PKCE (S256) is required." };
    return { ok: true as const, client, redirectUri, challenge: q.code_challenge as string, state: typeof q.state === "string" ? q.state : undefined, resource: typeof q.resource === "string" ? q.resource : undefined };
  };

  app.get("/oauth/authorize", (req, res) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-frame-options", "DENY");
    const p = authorizeParams(req.query as Record<string, unknown>);
    if (!p.ok) {
      res.status(400).send(page("Can't connect", `<h1>Can't connect</h1><p>${esc(p.error)}</p>`));
      return;
    }
    const user = deps.currentUser(req);
    if (!user) {
      const sso = deps.ssoProviders ?? [];
      const buttons = sso
        .map((b) => `<div class="row"><a class="btn${sso.length === 1 ? " primary" : ""}" style="flex:1;text-align:center;text-decoration:none" href="${esc(b.startPath)}?return=${encodeURIComponent(req.originalUrl)}">${esc(b.label)}</a></div>`)
        .join("");
      res.send(page("Sign in to Swaparang", `<h1>Sign in to Swaparang</h1><p><b>${esc(p.client.client_name)}</b> wants to use Swaparang on your behalf.</p>
${buttons}${buttons ? `<p style="text-align:center;margin:14px 0 6px">or with a Swaparang password</p>` : ""}
<form id="f"><label for="u">Username</label><input id="u" autocomplete="username" required><label for="p">Password</label><input id="p" type="password" autocomplete="current-password" required>
<div id="cw" hidden><label for="c">Code from your authenticator app, or a recovery code</label><input id="c" autocomplete="one-time-code" autocapitalize="off" spellcheck="false" maxlength="40"></div>
<p class="err" id="e" role="alert"></p><div class="row"><button class="${buttons ? "" : "primary"}" type="submit">Sign in</button></div></form>
<script src="/oauth-login.js"></script>`));
      return;
    }
    if (user.mustChangePassword) {
      res.send(page("Choose your password", `<h1>Choose your password</h1><p>Signed in as <b>${esc(user.username)}</b>. The password you were given was temporary, so pick your own (at least 10 characters).</p>
<form id="n"><label for="n1">New password</label><input id="n1" type="password" autocomplete="new-password" minlength="10" maxlength="200" required><label for="n2">Repeat new password</label><input id="n2" type="password" autocomplete="new-password" maxlength="200" required>
<p class="err" id="e" role="alert"></p><div class="row"><button class="primary" type="submit">Save and continue</button></div></form>
<script src="/oauth-login.js"></script>`));
      return;
    }
    const connections = deps.store.usableConnections(user.id);
    if (connections.length === 0) {
      res.status(400).send(page("No connection", `<h1>No model connection yet</h1><p>Ask an administrator to add a connection on the Gateway card, then connect again.</p>`));
      return;
    }
    const csrf = b64url(crypto.randomBytes(18));
    pendingCsrf.set(csrf, { userId: user.id, expires: Date.now() + 10 * 60_000 });
    const back = new URL(p.redirectUri);
    const hidden = Object.entries({ client_id: p.client.client_id, redirect_uri: p.redirectUri, code_challenge: p.challenge, state: p.state ?? "", resource: p.resource ?? "", csrf })
      .map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(v)}">`).join("");
    res.send(page("Allow access", `<h1>Allow ${esc(p.client.client_name)}?</h1>
<p>Signed in as <b>${esc(user.username)}</b>. It will get its own Swaparang key on your account: your monthly quota applies, its calls are metered, and you can revoke it any time on the Gateway card.</p>
<p>Personal data in your files and in its tool results is swapped for fakes before the AI sees it.</p>
<p>You'll return to <code>${esc(back.protocol === "https:" || back.protocol === "http:" ? back.host : back.protocol)}</code>.</p>
<form method="post" action="/oauth/authorize">${hidden}<div class="row"><button name="decision" value="deny" type="submit">Deny</button><button class="primary" name="decision" value="allow" type="submit">Allow</button></div></form>`));
  });

  const pendingCsrf = new Map<string, { userId: string; expires: number }>();

  app.post("/oauth/authorize", form, (req, res) => {
    res.setHeader("cache-control", "no-store");
    const b = req.body as Record<string, string>;
    const user = deps.currentUser(req);
    const token = pendingCsrf.get(String(b.csrf ?? ""));
    pendingCsrf.delete(String(b.csrf ?? ""));
    const p = authorizeParams({ ...b, response_type: "code", code_challenge_method: "S256" });
    if (!user || user.mustChangePassword || !token || token.userId !== user.id || token.expires < Date.now() || !p.ok) {
      res.status(400).send(page("Can't connect", `<h1>Can't connect</h1><p>The request expired or was invalid. Start again from your app.</p>`));
      return;
    }
    const target = new URL(p.redirectUri);
    if (p.state) target.searchParams.set("state", p.state);
    if (b.decision !== "allow") {
      target.searchParams.set("error", "access_denied");
      res.redirect(302, target.toString());
      return;
    }
    const code = b64url(crypto.randomBytes(32));
    codes.set(code, { clientId: p.client.client_id, redirectUri: p.redirectUri, challenge: p.challenge, userId: user.id, role: user.role, resource: p.resource, expires: Date.now() + 10 * 60_000 });
    for (const [k, c] of codes) if (c.expires < Date.now()) codes.delete(k);
    target.searchParams.set("code", code);
    target.searchParams.set("iss", origin(req));
    res.redirect(302, target.toString());
  });

  // ------------------------------------------------------------- token
  const clientAuth = (req: Request, b: Record<string, string>): Client | undefined => {
    let id = b.client_id;
    let secret = b.client_secret;
    const basic = String(req.headers.authorization ?? "");
    if (basic.toLowerCase().startsWith("basic ")) {
      const [u, s] = Buffer.from(basic.slice(6), "base64").toString("utf8").split(":");
      id = decodeURIComponent(u ?? "");
      secret = decodeURIComponent(s ?? "");
    }
    const client = clients[id ?? ""];
    if (!client) return undefined;
    if (client.token_endpoint_auth_method !== "none") {
      if (!secret || !client.client_secret_hash) return undefined;
      const a = Buffer.from(sha256(secret), "hex");
      const e = Buffer.from(client.client_secret_hash, "hex");
      if (a.length !== e.length || !crypto.timingSafeEqual(a, e)) return undefined;
    }
    return client;
  };

  /** A fresh Swaparang key for the user (the access token) plus a rotating refresh token */
  const issue = (client: Client, userId: string, role: string) => {
    const conn = deps.store.usableConnections(userId)[0];
    if (!conn) throw new Error("no_connection");
    const { key, secret } = deps.store.createKey({ id: userId, role }, { name: `OAuth: ${client.client_name}`.slice(0, 60), connectionId: conn.id });
    const refresh = b64url(crypto.randomBytes(32));
    refreshes.push({ hash: sha256(refresh), clientId: client.client_id, userId, role, keyId: key.id, created: new Date().toISOString() });
    if (refreshes.length > 10_000) refreshes = refreshes.slice(-10_000);
    persist();
    return { access_token: secret, token_type: "Bearer", refresh_token: refresh, scope: "mcp" };
  };

  app.post("/oauth/token", form, (req, res) => {
    res.setHeader("cache-control", "no-store");
    const ip = req.ip ?? "?";
    if (throttle.lockedFor(`tok:${ip}`) > 0) return oauthError(res, 429, "slow_down", "Too many failed token requests.");
    const b = { ...(req.body as Record<string, string>) };
    const client = clientAuth(req, b);
    const fail = (status: number, error: string, d: string) => {
      throttle.fail(`tok:${ip}`);
      return oauthError(res, status, error, d);
    };
    if (!client) return fail(401, "invalid_client", "Unknown client or bad client credentials.");
    try {
      if (b.grant_type === "authorization_code") {
        const c = codes.get(String(b.code ?? ""));
        codes.delete(String(b.code ?? ""));
        if (!c || c.expires < Date.now() || c.clientId !== client.client_id || c.redirectUri !== b.redirect_uri) return fail(400, "invalid_grant", "Invalid or expired code.");
        if (typeof b.code_verifier !== "string" || b64url(crypto.createHash("sha256").update(b.code_verifier).digest()) !== c.challenge) return fail(400, "invalid_grant", "PKCE verification failed.");
        throttle.succeed(`tok:${ip}`);
        return res.json(issue(client, c.userId, c.role));
      }
      if (b.grant_type === "refresh_token") {
        const h = sha256(String(b.refresh_token ?? ""));
        const r = refreshes.find((x) => x.hash === h);
        if (!r || r.clientId !== client.client_id) return fail(400, "invalid_grant", "Invalid refresh token.");
        // rotation: the old token and its key stop working, a new pair is issued
        refreshes = refreshes.filter((x) => x !== r);
        try {
          deps.store.revokeKey({ id: r.userId, role: "user" }, r.keyId);
        } catch {
          // already revoked on the Gateway card
        }
        throttle.succeed(`tok:${ip}`);
        return res.json(issue(client, r.userId, r.role ?? "user"));
      }
      return oauthError(res, 400, "unsupported_grant_type", "Use authorization_code or refresh_token.");
    } catch (err) {
      if ((err as Error).message === "no_connection") return oauthError(res, 400, "invalid_request", "No model connection is available for this account.");
      return oauthError(res, 400, "invalid_request", (err as Error).message);
    }
  });

  app.post("/oauth/revoke", form, (req, res) => {
    const b = req.body as Record<string, string>;
    const client = clientAuth(req, b);
    if (!client) return oauthError(res, 401, "invalid_client", "Unknown client.");
    const token = String(b.token ?? "");
    const r = refreshes.find((x) => x.hash === sha256(token) && x.clientId === client.client_id);
    const k = isGatewayKey(token) ? deps.store.verifyKey(token) : r ? deps.store.verifyKeyById(r.keyId) : undefined;
    if (k && (r || refreshes.some((x) => x.keyId === k.id && x.clientId === client.client_id))) {
      try {
        deps.store.revokeKey({ id: k.owner, role: "user" }, k.id);
      } catch {
        // gone already
      }
      refreshes = refreshes.filter((x) => x.keyId !== k.id);
      persist();
    }
    res.status(200).json({});
  });

  return { origin };
}
