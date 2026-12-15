// SPDX-License-Identifier: AGPL-3.0-only
import crypto from "node:crypto";

/**
 * Sign-in through an external OpenID Connect provider (Keycloak, Auth0, Okta, Entra ID, Google,
 * Authentik, Zitadel...): authorization code flow with PKCE, state and nonce, ID token checked against
 * the provider's published keys (JWKS). No client library: discovery, token exchange and the JWT check
 * are a few requests and node:crypto.
 *
 * Configuration (all from the environment, secrets never in code):
 *   SWAPARANG_OIDC_ISSUER            issuer URL, e.g. https://swaparang.example.com/kc/realms/swaparang
 *   SWAPARANG_OIDC_CLIENT_ID         client registered at the provider
 *   SWAPARANG_OIDC_CLIENT_SECRET     its secret (confidential client); blank for a public client (PKCE only)
 *   SWAPARANG_OIDC_REDIRECT_URI      default <SWAPARANG_PUBLIC_URL or request origin>/api/auth/oidc/callback
 *   SWAPARANG_OIDC_SCOPES            default "openid profile email"
 *   SWAPARANG_OIDC_LABEL             button text, default "Sign in with SSO"
 *   SWAPARANG_OIDC_ADMIN_EMAILS      verified emails that get the admin role (comma-separated)
 *   SWAPARANG_OIDC_ADMIN_GROUPS      group / role values in SWAPARANG_OIDC_GROUPS_CLAIM that get admin
 *   SWAPARANG_OIDC_GROUPS_CLAIM      claim holding groups or roles, default "groups" (dot path allowed,
 *                                e.g. realm_access.roles, or a full URL claim name for Auth0)
 *   SWAPARANG_OIDC_ALLOWED_DOMAINS   only verified emails at these domains may sign in (optional)
 *   SWAPARANG_OIDC_ALLOWED_GROUPS    only members of these groups may sign in (optional)
 */

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret?: string;
  redirectUri?: string;
  scopes: string;
  label: string;
  adminEmails: string[];
  adminGroups: string[];
  groupsClaim: string;
  allowedDomains: string[];
  allowedGroups: string[];
  /** request timeout for the provider, ms */
  timeoutMs?: number;
}

export type Claims = Record<string, unknown>;

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
  end_session_endpoint?: string;
}

const list = (v: string | undefined) =>
  (v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

/** Configuration from the environment, or undefined when OIDC sign-in is not set up */
export function oidcFromEnv(env = process.env): OidcConfig | undefined {
  const issuer = env.SWAPARANG_OIDC_ISSUER?.trim();
  const clientId = env.SWAPARANG_OIDC_CLIENT_ID?.trim();
  if (!issuer && !clientId) return undefined;
  if (!issuer || !clientId) throw new Error("OIDC sign-in needs both SWAPARANG_OIDC_ISSUER and SWAPARANG_OIDC_CLIENT_ID.");
  const url = new URL(issuer);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && (loopback || env.SWAPARANG_OIDC_ALLOW_HTTP === "1"))) {
    throw new Error("SWAPARANG_OIDC_ISSUER must be https (http only for localhost, or with SWAPARANG_OIDC_ALLOW_HTTP=1 on a private network).");
  }
  return {
    issuer: issuer.replace(/\/+$/, ""),
    clientId,
    clientSecret: env.SWAPARANG_OIDC_CLIENT_SECRET || undefined,
    redirectUri: env.SWAPARANG_OIDC_REDIRECT_URI?.trim() || undefined,
    scopes: env.SWAPARANG_OIDC_SCOPES?.trim() || "openid profile email",
    label: env.SWAPARANG_OIDC_LABEL?.trim() || "Sign in with SSO",
    adminEmails: list(env.SWAPARANG_OIDC_ADMIN_EMAILS).map((e) => e.toLowerCase()),
    adminGroups: list(env.SWAPARANG_OIDC_ADMIN_GROUPS),
    groupsClaim: env.SWAPARANG_OIDC_GROUPS_CLAIM?.trim() || "groups",
    allowedDomains: list(env.SWAPARANG_OIDC_ALLOWED_DOMAINS).map((d) => d.toLowerCase().replace(/^@/, "")),
    allowedGroups: list(env.SWAPARANG_OIDC_ALLOWED_GROUPS)
  };
}

/** Groups / roles from the configured claim: a plain name, a full (URL) claim name, or a dot path */
export function groupsOf(claims: Claims, claim: string): string[] {
  let v: unknown = claim in claims ? claims[claim] : undefined;
  if (v === undefined) {
    v = claim.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), claims);
  }
  if (typeof v === "string") return [v];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** The email, only when the provider says it's verified (an unverified one could be anyone's) */
export function verifiedEmail(claims: Claims): string | undefined {
  const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
  return email && (claims.email_verified === true || claims.email_verified === "true") ? email : undefined;
}

/** Whether this person may sign in at all, and with which role */
export function decideAccess(claims: Claims, cfg: OidcConfig): { allowed: true; admin: boolean } | { allowed: false; reason: string } {
  const email = verifiedEmail(claims);
  const groups = groupsOf(claims, cfg.groupsClaim);
  if (cfg.allowedDomains.length && !(email && cfg.allowedDomains.includes(email.split("@")[1]))) {
    return { allowed: false, reason: "Your account's email domain is not allowed to sign in to Swaparang." };
  }
  if (cfg.allowedGroups.length && !groups.some((g) => cfg.allowedGroups.includes(g))) {
    return { allowed: false, reason: "Your account is not in a group that may sign in to Swaparang." };
  }
  const admin = (!!email && cfg.adminEmails.includes(email)) || groups.some((g) => cfg.adminGroups.includes(g));
  return { allowed: true, admin };
}

/** A Swaparang username (3-32 of A-Z a-z 0-9 . _ -) from the provider's name for the person */
export function usernameFrom(claims: Claims): string {
  const raw = [claims.preferred_username, claims.nickname, typeof claims.email === "string" ? claims.email.split("@")[0] : undefined, claims.name]
    .find((v): v is string => typeof v === "string" && v.trim() !== "") ?? "user";
  let u = raw.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 28);
  if (u.length < 3) u = `sso-${u || "user"}`.slice(0, 28);
  return u;
}

const b64urlJson = (part: string): Record<string, unknown> => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

const ALGS: Record<string, { hash: string; kty: string; pss?: boolean; ec?: boolean }> = {
  RS256: { hash: "sha256", kty: "RSA" },
  RS384: { hash: "sha384", kty: "RSA" },
  RS512: { hash: "sha512", kty: "RSA" },
  PS256: { hash: "sha256", kty: "RSA", pss: true },
  PS384: { hash: "sha384", kty: "RSA", pss: true },
  PS512: { hash: "sha512", kty: "RSA", pss: true },
  ES256: { hash: "sha256", kty: "EC", ec: true },
  ES384: { hash: "sha384", kty: "EC", ec: true },
  ES512: { hash: "sha512", kty: "EC", ec: true }
};

/** Verifies a JWT's signature against a JWKS key set and returns header + payload (claims not checked here) */
export function verifyJwtSignature(jwt: string, jwks: { keys?: Array<Record<string, unknown>> }): { header: Record<string, unknown>; payload: Claims } {
  const parts = jwt.split(".");
  if (parts.length !== 3) throw new Error("ID token is not a JWT.");
  const header = b64urlJson(parts[0]);
  const alg = typeof header.alg === "string" ? header.alg : "";
  const spec = ALGS[alg];
  if (!spec) throw new Error(`ID token algorithm "${alg}" is not accepted.`); // never "none" or HS* with a public key
  const keys = (jwks.keys ?? []).filter((k) => k.kty === spec.kty && (k.use === undefined || k.use === "sig") && (!header.kid || k.kid === header.kid));
  if (!keys.length) throw new Error("No matching signing key for the ID token.");
  const data = Buffer.from(`${parts[0]}.${parts[1]}`);
  const sig = Buffer.from(parts[2], "base64url");
  const ok = keys.some((jwk) => {
    try {
      const key = crypto.createPublicKey({ key: jwk as crypto.JsonWebKey, format: "jwk" });
      return crypto.verify(
        spec.hash,
        data,
        spec.ec
          ? { key, dsaEncoding: "ieee-p1363" }
          : spec.pss
            ? { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST }
            : key,
        sig
      );
    } catch {
      return false;
    }
  });
  if (!ok) throw new Error("ID token signature is invalid.");
  return { header, payload: b64urlJson(parts[1]) };
}

/** Checks the ID token's claims: issuer, audience, authorized party, expiry and the nonce we sent */
export function checkIdTokenClaims(p: Claims, opts: { issuer: string; clientId: string; nonce: string; now?: number; acceptIssuers?: string[] }): void {
  const now = Math.floor((opts.now ?? Date.now()) / 1000);
  const skew = 120;
  if (p.iss !== opts.issuer && !(opts.acceptIssuers ?? []).includes(String(p.iss))) throw new Error("ID token issuer does not match.");
  const aud = Array.isArray(p.aud) ? p.aud : [p.aud];
  if (!aud.includes(opts.clientId)) throw new Error("ID token is not for this client.");
  if (aud.length > 1 && p.azp !== undefined && p.azp !== opts.clientId) throw new Error("ID token authorized party does not match.");
  if (typeof p.exp !== "number" || p.exp + skew < now) throw new Error("ID token has expired.");
  if (typeof p.iat === "number" && p.iat - skew > now) throw new Error("ID token is issued in the future.");
  if (typeof p.nonce !== "string" || p.nonce.length !== opts.nonce.length || !crypto.timingSafeEqual(Buffer.from(p.nonce), Buffer.from(opts.nonce))) {
    throw new Error("ID token nonce does not match.");
  }
  if (typeof p.sub !== "string" || !p.sub) throw new Error("ID token has no subject.");
}

interface Pending {
  verifier: string;
  nonce: string;
  browser: string;
  returnTo: string;
  redirectUri: string;
  expires: number;
}

/** A local path to come back to after sign-in; anything else (another site, //host) becomes "/" */
export function safeReturnTo(v: unknown): string {
  if (typeof v !== "string" || !v.startsWith("/") || v.startsWith("//") || v.startsWith("/\\") || v.length > 2000) return "/";
  return /[\r\n]/.test(v) ? "/" : v;
}

export class OidcClient {
  private discovery?: { doc: Discovery; at: number };
  private jwks?: { doc: { keys?: Array<Record<string, unknown>> }; at: number };
  private pending = new Map<string, Pending>();

  /** acceptIssuers: other spellings of the issuer the provider puts in ID tokens (Google: without https://) */
  constructor(
    readonly cfg: OidcConfig,
    private readonly opts: { acceptIssuers?: string[] } = {}
  ) {}

  private async getJson(url: string, init?: RequestInit): Promise<Record<string, unknown>> {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 10_000) });
    if (!res.ok) throw new Error(`identity provider HTTP ${res.status} from ${new URL(url).pathname}`);
    return (await res.json()) as Record<string, unknown>;
  }

  async meta(): Promise<Discovery> {
    if (this.discovery && Date.now() - this.discovery.at < 3600_000) return this.discovery.doc;
    const doc = (await this.getJson(`${this.cfg.issuer}/.well-known/openid-configuration`)) as unknown as Discovery;
    if (doc.issuer?.replace(/\/+$/, "") !== this.cfg.issuer) throw new Error("The provider's discovery document names a different issuer.");
    for (const k of ["authorization_endpoint", "token_endpoint", "jwks_uri"] as const) if (typeof doc[k] !== "string") throw new Error(`The provider's discovery document has no ${k}.`);
    this.discovery = { doc, at: Date.now() };
    return doc;
  }

  private async keys(force = false) {
    if (!force && this.jwks && Date.now() - this.jwks.at < 3600_000) return this.jwks.doc;
    const doc = await this.getJson((await this.meta()).jwks_uri);
    this.jwks = { doc: doc as { keys?: Array<Record<string, unknown>> }, at: Date.now() };
    return this.jwks.doc;
  }

  /** Starts a sign-in: the provider URL to send the browser to, and a value for the browser's cookie */
  async start(redirectUri: string, returnTo: string): Promise<{ url: string; browser: string }> {
    const m = await this.meta();
    const state = crypto.randomBytes(24).toString("base64url");
    const verifier = crypto.randomBytes(48).toString("base64url");
    const nonce = crypto.randomBytes(24).toString("base64url");
    const browser = crypto.randomBytes(24).toString("base64url");
    this.sweep();
    if (this.pending.size > 10_000) throw new Error("Too many sign-ins in progress. Try again in a minute.");
    this.pending.set(state, { verifier, nonce, browser, returnTo: safeReturnTo(returnTo), redirectUri, expires: Date.now() + 10 * 60_000 });
    const url = new URL(m.authorization_endpoint);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: this.cfg.clientId,
      redirect_uri: redirectUri,
      scope: this.cfg.scopes,
      state,
      nonce,
      code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256"
    }).toString();
    return { url: url.toString(), browser };
  }

  /** Finishes a sign-in: checks state against the browser cookie, swaps the code, verifies the ID token */
  async finish(q: { state?: unknown; code?: unknown; error?: unknown; error_description?: unknown }, browser: string | undefined): Promise<{ claims: Claims; returnTo: string }> {
    const state = typeof q.state === "string" ? q.state : "";
    const p = this.pending.get(state);
    if (p) this.pending.delete(state); // one use, whatever happens next
    if (!p || p.expires < Date.now()) throw new Error("This sign-in has expired or was already used. Start again.");
    if (!browser || browser.length !== p.browser.length || !crypto.timingSafeEqual(Buffer.from(browser), Buffer.from(p.browser))) {
      throw new Error("This sign-in was started in another browser. Start again.");
    }
    if (typeof q.error === "string") throw new Error(`The identity provider refused the sign-in: ${String(q.error_description ?? q.error).slice(0, 200)}`);
    const code = typeof q.code === "string" ? q.code : "";
    if (!code) throw new Error("The identity provider sent no code.");
    const m = await this.meta();
    const body = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: p.redirectUri, code_verifier: p.verifier, client_id: this.cfg.clientId });
    if (this.cfg.clientSecret) body.set("client_secret", this.cfg.clientSecret);
    const tok = await this.getJson(m.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body });
    const idToken = typeof tok.id_token === "string" ? tok.id_token : "";
    if (!idToken) throw new Error("The identity provider returned no ID token (is the openid scope allowed?).");
    let verified;
    try {
      verified = verifyJwtSignature(idToken, await this.keys());
    } catch (err) {
      if (!/No matching signing key/.test((err as Error).message)) throw err;
      verified = verifyJwtSignature(idToken, await this.keys(true)); // the provider rotated its keys
    }
    checkIdTokenClaims(verified.payload, { issuer: this.cfg.issuer, clientId: this.cfg.clientId, nonce: p.nonce, acceptIssuers: this.opts.acceptIssuers });
    let claims: Claims = verified.payload;
    // Groups and verified email often come only from userinfo; the ID token's subject stays authoritative
    if (m.userinfo_endpoint && typeof tok.access_token === "string") {
      try {
        const info = await this.getJson(m.userinfo_endpoint, { headers: { authorization: `Bearer ${tok.access_token}`, accept: "application/json" } });
        if (info.sub === claims.sub) claims = { ...info, ...claims };
      } catch {
        // userinfo is optional: the ID token alone is enough
      }
    }
    return { claims, returnTo: p.returnTo };
  }

  private sweep() {
    const now = Date.now();
    for (const [s, p] of this.pending) if (p.expires < now) this.pending.delete(s);
  }
}

export const OIDC_COOKIE = "swaparang_oidc";

/** Ties the sign-in to this browser. Lax (not Strict): it must come back on the provider's redirect.
 *  Path /api/auth: every provider's callback (/api/auth/oidc/..., /api/auth/sso/<id>/...) sees it */
export function oidcCookie(value: string, secure: boolean): string {
  return `${OIDC_COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/api/auth; Max-Age=600${secure ? "; Secure" : ""}`;
}

export function clearedOidcCookie(): string {
  return `${OIDC_COOKIE}=; HttpOnly; SameSite=Lax; Path=/api/auth; Max-Age=0`;
}

export const INVITE_COOKIE = "swaparang_invite";
/** The invite a sign-in link carried, kept while the person is at the provider (a hash, not the code) */
export function inviteCookie(value: string, secure: boolean): string {
  return `${INVITE_COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/api/auth; Max-Age=900${secure ? "; Secure" : ""}`;
}
export function clearedInviteCookie(): string {
  return `${INVITE_COOKIE}=; HttpOnly; SameSite=Lax; Path=/api/auth; Max-Age=0`;
}
