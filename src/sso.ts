// SPDX-License-Identifier: AGPL-3.0-only
import crypto from "node:crypto";
import { OidcClient, decideAccess, safeReturnTo, usernameFrom, verifiedEmail, type OidcConfig } from "./oidc.js";

/**
 * Sign-in providers, several at once, each with its own button: Google (OpenID Connect), GitHub
 * (OAuth 2.0: it has no ID token, so the account and its verified email come from GitHub's API),
 * and any OpenID Connect provider (SWAPARANG_OIDC_*: Keycloak, Auth0, Okta, Entra ID...).
 *
 * Configuration (from the environment; client secrets never in code):
 *   SWAPARANG_GOOGLE_CLIENT_ID, SWAPARANG_GOOGLE_CLIENT_SECRET    Google Cloud OAuth client (Web application)
 *   SWAPARANG_GITHUB_CLIENT_ID, SWAPARANG_GITHUB_CLIENT_SECRET    GitHub OAuth app
 *   SWAPARANG_OIDC_*                                          a generic OIDC provider (see oidc.ts)
 *   redirect URIs: <public URL>/api/auth/sso/google/callback, .../sso/github/callback, and for the
 *   generic provider /api/auth/oidc/callback (SWAPARANG_<GOOGLE|GITHUB>_REDIRECT_URI to override)
 *
 * Who may sign in (all providers; a person who already has an account may always sign in again):
 *   SWAPARANG_SSO_SIGNUP            open (default): anyone who signs in with a provider gets an account
 *                               invite: new accounts need the invite code (SWAPARANG_SSO_INVITE_CODE),
 *                                       given as ?invite=... on the sign-in link
 *                               closed: no new accounts; existing ones still sign in
 *   SWAPARANG_SSO_ALLOWED_DOMAINS   only verified emails at these domains (comma-separated)
 *   SWAPARANG_SSO_ALLOWED_EMAILS    only these verified emails (with domains: either list lets one in)
 *   SWAPARANG_SSO_ADMIN_EMAILS      verified emails that get the admin role
 *   SWAPARANG_SSO_MONTHLY_LIMIT     calls a month for each new account (0 or blank = no limit)
 */

export interface SsoIdentity {
  /** issuer: the provider's URL; with sub it identifies the account */
  iss: string;
  sub: string;
  username: string;
  /** a verified email only */
  email?: string;
  provider: string;
}

export interface SsoProvider {
  id: string;
  label: string;
  /** where the provider sends the browser back to, from the public origin */
  callbackPath: string;
  redirectUri?: string;
  start(redirectUri: string, returnTo: string): Promise<{ url: string; browser: string }>;
  finish(q: Record<string, unknown>, browser: string | undefined): Promise<{ identity: SsoIdentity; returnTo: string; access?: { allowed: boolean; admin: boolean; reason?: string } }>;
}

export interface SignupPolicy {
  mode: "open" | "invite" | "closed";
  inviteCode?: string;
  allowedDomains: string[];
  allowedEmails: string[];
  adminEmails: string[];
  monthlyLimit: number;
}

const list = (v: string | undefined) =>
  (v ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

export function signupPolicyFromEnv(env = process.env): SignupPolicy {
  const raw = (env.SWAPARANG_SSO_SIGNUP ?? "open").trim().toLowerCase();
  const mode = raw === "invite" || raw === "closed" ? raw : "open";
  const inviteCode = env.SWAPARANG_SSO_INVITE_CODE?.trim() || undefined;
  if (mode === "invite" && (!inviteCode || inviteCode.length < 8)) throw new Error("SWAPARANG_SSO_SIGNUP=invite needs SWAPARANG_SSO_INVITE_CODE (at least 8 characters).");
  const limit = Number(env.SWAPARANG_SSO_MONTHLY_LIMIT);
  return {
    mode,
    inviteCode,
    allowedDomains: list(env.SWAPARANG_SSO_ALLOWED_DOMAINS).map((d) => d.replace(/^@/, "")),
    allowedEmails: list(env.SWAPARANG_SSO_ALLOWED_EMAILS),
    adminEmails: list(env.SWAPARANG_SSO_ADMIN_EMAILS),
    monthlyLimit: Number.isInteger(limit) && limit > 0 ? limit : 0
  };
}

/**
 * Whether this person may sign in. `existing`: they already have an account (sign-up rules don't
 * apply to them, the allow-lists do). `invited`: the browser brought the right invite code.
 */
export function decideSignIn(id: SsoIdentity, policy: SignupPolicy, opts: { existing: boolean; invited: boolean }): { allowed: true; admin: boolean } | { allowed: false; reason: string } {
  const email = id.email?.toLowerCase();
  const listed = policy.allowedDomains.length > 0 || policy.allowedEmails.length > 0;
  if (listed) {
    const ok = !!email && (policy.allowedEmails.includes(email) || policy.allowedDomains.includes(email.split("@")[1] ?? ""));
    if (!ok) return { allowed: false, reason: email ? `${email} is not on this service's allow-list.` : "This service needs a verified email address, and the provider sent none." };
  }
  const admin = !!email && policy.adminEmails.includes(email);
  if (opts.existing || admin) return { allowed: true, admin };
  if (policy.mode === "closed") return { allowed: false, reason: "This service is not taking new sign-ups. Ask its owner for access." };
  if (policy.mode === "invite" && !opts.invited) return { allowed: false, reason: "This service is invite-only. Use the sign-in link from your invitation." };
  return { allowed: true, admin };
}

/** The invite cookie's value for a code: a hash, so the code itself is never stored in the browser */
export function inviteToken(code: string): string {
  return crypto.createHash("sha256").update(`cloak-invite\u0000${code}`).digest("base64url");
}

export function inviteMatches(cookieValue: string | undefined, policy: SignupPolicy): boolean {
  if (!cookieValue || !policy.inviteCode) return false;
  const want = Buffer.from(inviteToken(policy.inviteCode));
  const got = Buffer.from(cookieValue);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

/** An OpenID Connect provider (Google, or the generic SWAPARANG_OIDC_* one) */
export function oidcProvider(id: string, cfg: OidcConfig, callbackPath: string, opts?: { acceptIssuers?: string[]; useGroups?: boolean }): SsoProvider {
  const client = new OidcClient(cfg, { acceptIssuers: opts?.acceptIssuers });
  return {
    id,
    label: cfg.label,
    callbackPath,
    redirectUri: cfg.redirectUri,
    start: (redirectUri, returnTo) => client.start(redirectUri, returnTo),
    async finish(q, browser) {
      const { claims, returnTo } = await client.finish(q, browser);
      const identity: SsoIdentity = { iss: cfg.issuer, sub: String(claims.sub), username: usernameFrom(claims), email: verifiedEmail(claims), provider: id };
      // the generic provider keeps its own rules (groups, its admin list) on top of the shared ones
      const access = opts?.useGroups ? decideAccess(claims, cfg) : undefined;
      return { identity, returnTo, access: access ? { allowed: access.allowed, admin: access.allowed && access.admin, reason: access.allowed ? undefined : access.reason } : undefined };
    }
  };
}

export const GOOGLE_ISSUER = "https://accounts.google.com";

export function googleProvider(env = process.env): SsoProvider | undefined {
  const clientId = env.SWAPARANG_GOOGLE_CLIENT_ID?.trim();
  if (!clientId) return undefined;
  const clientSecret = env.SWAPARANG_GOOGLE_CLIENT_SECRET?.trim();
  if (!clientSecret) throw new Error("Google sign-in needs SWAPARANG_GOOGLE_CLIENT_SECRET as well as SWAPARANG_GOOGLE_CLIENT_ID.");
  const cfg: OidcConfig = {
    issuer: GOOGLE_ISSUER,
    clientId,
    clientSecret,
    redirectUri: env.SWAPARANG_GOOGLE_REDIRECT_URI?.trim() || undefined,
    scopes: "openid email profile",
    label: "Sign in with Google",
    adminEmails: [],
    adminGroups: [],
    groupsClaim: "groups",
    allowedDomains: [],
    allowedGroups: []
  };
  // Google's ID tokens name the issuer with or without the scheme
  return oidcProvider("google", cfg, "/api/auth/sso/google/callback", { acceptIssuers: [GOOGLE_ISSUER, "accounts.google.com"] });
}

interface GithubPending {
  verifier: string;
  browser: string;
  returnTo: string;
  redirectUri: string;
  expires: number;
}

/** GitHub OAuth app: state + PKCE + client secret; the account from /user, the email from /user/emails */
export function githubProvider(env = process.env, fetchImpl: typeof fetch = fetch): SsoProvider | undefined {
  const clientId = env.SWAPARANG_GITHUB_CLIENT_ID?.trim();
  if (!clientId) return undefined;
  const clientSecret = env.SWAPARANG_GITHUB_CLIENT_SECRET?.trim();
  if (!clientSecret) throw new Error("GitHub sign-in needs SWAPARANG_GITHUB_CLIENT_SECRET as well as SWAPARANG_GITHUB_CLIENT_ID.");
  const web = (env.SWAPARANG_GITHUB_URL?.trim() || "https://github.com").replace(/\/+$/, "");
  const api = (env.SWAPARANG_GITHUB_API_URL?.trim() || "https://api.github.com").replace(/\/+$/, "");
  const pending = new Map<string, GithubPending>();
  const getJson = async (url: string, init?: RequestInit) => {
    const r = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`GitHub HTTP ${r.status} from ${new URL(url).pathname}`);
    return (await r.json()) as unknown;
  };
  return {
    id: "github",
    label: "Sign in with GitHub",
    callbackPath: "/api/auth/sso/github/callback",
    redirectUri: env.SWAPARANG_GITHUB_REDIRECT_URI?.trim() || undefined,
    async start(redirectUri, returnTo) {
      const now = Date.now();
      for (const [s, p] of pending) if (p.expires < now) pending.delete(s);
      if (pending.size > 10_000) throw new Error("Too many sign-ins in progress. Try again in a minute.");
      const state = crypto.randomBytes(24).toString("base64url");
      const verifier = crypto.randomBytes(48).toString("base64url");
      const browser = crypto.randomBytes(24).toString("base64url");
      pending.set(state, { verifier, browser, returnTo: safeReturnTo(returnTo), redirectUri, expires: now + 10 * 60_000 });
      const url = new URL(`${web}/login/oauth/authorize`);
      url.search = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        scope: "read:user user:email",
        state,
        allow_signup: "true",
        code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256"
      }).toString();
      return { url: url.toString(), browser };
    },
    async finish(q, browser) {
      const state = typeof q.state === "string" ? q.state : "";
      const p = pending.get(state);
      if (p) pending.delete(state);
      if (!p || p.expires < Date.now()) throw new Error("This sign-in has expired or was already used. Start again.");
      if (!browser || browser.length !== p.browser.length || !crypto.timingSafeEqual(Buffer.from(browser), Buffer.from(p.browser))) throw new Error("This sign-in was started in another browser. Start again.");
      if (typeof q.error === "string") throw new Error(`GitHub refused the sign-in: ${String(q.error_description ?? q.error).slice(0, 200)}`);
      const code = typeof q.code === "string" ? q.code : "";
      if (!code) throw new Error("GitHub sent no code.");
      const tok = (await getJson(`${web}/login/oauth/access_token`, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: p.redirectUri, code_verifier: p.verifier })
      })) as Record<string, unknown>;
      const access = typeof tok.access_token === "string" ? tok.access_token : "";
      if (!access) throw new Error(`GitHub gave no access token${typeof tok.error === "string" ? `: ${tok.error}` : ""}.`);
      const headers = { authorization: `Bearer ${access}`, accept: "application/vnd.github+json", "user-agent": "swaparang-sso" };
      const user = (await getJson(`${api}/user`, { headers })) as Record<string, unknown>;
      if (typeof user.id !== "number" && typeof user.id !== "string") throw new Error("GitHub sent no account id.");
      let email: string | undefined;
      try {
        const emails = (await getJson(`${api}/user/emails`, { headers })) as Array<{ email?: string; primary?: boolean; verified?: boolean }>;
        const ok = (Array.isArray(emails) ? emails : []).filter((e) => e.verified && typeof e.email === "string" && !/@users\.noreply\.github\.com$/i.test(e.email));
        email = (ok.find((e) => e.primary) ?? ok[0])?.email?.toLowerCase();
      } catch {
        // no email scope granted: signs in without an email (new accounts need one)
      }
      const login = typeof user.login === "string" ? user.login : `github-${String(user.id)}`;
      return { identity: { iss: web, sub: String(user.id), username: login.replace(/[^\w.-]/g, "").slice(0, 32) || `github-${String(user.id)}`, email, provider: "github" }, returnTo: p.returnTo };
    }
  };
}

/** Every configured provider, in button order: Google, GitHub, then the generic OIDC one */
export function ssoProvidersFromEnv(env = process.env, generic?: OidcConfig): SsoProvider[] {
  const out: SsoProvider[] = [];
  const g = googleProvider(env);
  if (g) out.push(g);
  const gh = githubProvider(env);
  if (gh) out.push(gh);
  if (generic) out.push(oidcProvider("oidc", generic, "/api/auth/oidc/callback", { useGroups: true }));
  return out;
}

