// SPDX-License-Identifier: AGPL-3.0-only
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { hashRecovery, matchCode, sixDigits } from "./two-step.js";

/**
 * Local accounts for the workbench. Admins manage users and the organisation guardrails;
 * users can only add their own (stricter) guardrail rules on top.
 *
 * Passwords are scrypt-hashed with a per-user salt. Sessions live in memory (a restart logs everyone
 * out) and travel in an HttpOnly, SameSite=Strict cookie, which together with the Host/Origin checks
 * in server.ts keeps other websites from using a logged-in browser.
 */

export type Role = "admin" | "user";

export interface User {
  id: string;
  username: string;
  role: Role;
  /** "" for an account that signs in only through the identity provider */
  passwordHash: string;
  createdAt: string;
  /** set for an account made by OIDC sign-in: the provider's issuer and subject identify it */
  oidc?: { iss: string; sub: string; email?: string; adminFromProvider?: boolean; provider?: string };
  /** calls a calendar month across all this person's keys (chat + MCP); 0 or unset = no limit */
  monthlyLimit?: number;
  /** turned off by an admin: no sign-in, keys refused */
  disabled?: boolean;
  /** the password was set by an admin: the person picks their own before anything else works */
  mustChangePassword?: boolean;
  /** second step at sign-in: the authenticator secret (encrypted), the last code's time step, hashes of unused recovery codes */
  twoStep?: { secretEnc: string; lastStep: number; recovery: string[] };
}

export interface SessionUser {
  id: string;
  username: string;
  role: Role;
  /** "sso" when signed in through the identity provider */
  via?: "sso";
  /** signed in with a temporary password: only choosing a new one is allowed */
  mustChangePassword?: boolean;
  /** a code is asked for at sign-in */
  twoStep?: boolean;
  /** unused recovery codes */
  recoveryLeft?: number;
}

export type PublicUser = Omit<User, "passwordHash" | "twoStep">;

const SCRYPT_KEYLEN = 32;
const SCRYPT_OPTS = { N: 16384, r: 8, p: 1 };

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, SCRYPT_KEYLEN, SCRYPT_OPTS);
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [scheme, saltHex, hashHex] = stored.split("$");
  if (scheme !== "scrypt" || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, "hex");
  const actual = crypto.scryptSync(password, Buffer.from(saltHex, "hex"), expected.length, SCRYPT_OPTS);
  return crypto.timingSafeEqual(actual, expected);
}

// A fixed hash to compare against when the username doesn't exist, so timing doesn't reveal valid names
const DUMMY_HASH = hashPassword(crypto.randomBytes(12).toString("hex"));

export function validateUsername(username: unknown): string {
  const u = typeof username === "string" ? username.trim() : "";
  if (!/^[A-Za-z0-9._-]{3,32}$/.test(u)) throw new Error("Username must be 3-32 characters: letters, digits, dot, dash or underscore.");
  return u;
}

export function validatePassword(password: unknown): string {
  const p = typeof password === "string" ? password : "";
  if (p.length < 10) throw new Error("Password must be at least 10 characters.");
  if (p.length > 200) throw new Error("Password must be at most 200 characters.");
  return p;
}

export class UserStore {
  private users: User[] = [];

  constructor(private filePath?: string) {
    if (filePath && fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as { users?: User[] };
        this.users = (parsed.users ?? []).filter((u) => u && u.id && u.username && (u.passwordHash || u.oidc?.sub) && (u.role === "admin" || u.role === "user"));
      } catch (err) {
        // Refuse to start with an unreadable user file rather than silently allowing a new first-run admin
        throw new Error(`Could not read users file ${filePath}: ${(err as Error).message}`);
      }
    }
  }

  get persisted(): boolean {
    return !!this.filePath;
  }

  count(): number {
    return this.users.length;
  }

  list(): Array<Omit<PublicUser, "oidc"> & { sso?: { email?: string; provider?: string }; twoStep?: boolean }> {
    return this.users.map(({ passwordHash: _h, oidc, twoStep, ...u }) => ({ ...u, ...(twoStep ? { twoStep: true } : {}), ...(oidc ? { sso: { email: oidc.email, provider: oidc.provider } } : {}) }));
  }

  /** an admin sets a person's monthly call limit (0 = none) */
  setMonthlyLimit(id: string, limit: unknown): User {
    const u = this.get(id);
    if (!u) throw new Error("No such user.");
    const n = Number(limit);
    if (!Number.isInteger(n) || n < 0 || n > 100_000_000) throw new Error("The monthly limit must be a whole number (0 = no limit).");
    u.monthlyLimit = n || undefined;
    this.persist();
    return u;
  }

  /** an admin turns a person's access off or on (not their own) */
  setDisabled(id: string, disabled: boolean): User {
    const u = this.get(id);
    if (!u) throw new Error("No such user.");
    if (disabled && u.role === "admin" && this.users.filter((x) => x.role === "admin" && !x.disabled).length <= 1) throw new Error("Keep at least one admin who can sign in.");
    u.disabled = disabled || undefined;
    this.persist();
    return u;
  }

  get(id: string): User | undefined {
    return this.users.find((u) => u.id === id);
  }

  findByName(username: string): User | undefined {
    const key = username.trim().toLowerCase();
    return this.users.find((u) => u.username.toLowerCase() === key);
  }

  /** Returns the user for a correct username/password, otherwise undefined (constant-ish time). */
  authenticate(username: string, password: string): User | undefined {
    const user = this.findByName(username);
    const ok = verifyPassword(password, user?.passwordHash || DUMMY_HASH);
    return ok && user ? user : undefined;
  }

  findByOidc(iss: string, sub: string): User | undefined {
    return this.users.find((u) => u.oidc?.iss === iss && u.oidc.sub === sub);
  }

  /**
   * The account for someone signed in through the identity provider: found by issuer + subject (never
   * by username or email, so a provider account can't take over a local one), or created with role
   * "user" and a free username. adminFromProvider grants admin; when the provider stops granting it,
   * an admin role that came from the provider is taken back (one an admin gave by hand stays).
   */
  upsertOidc(input: { iss: string; sub: string; username: string; email?: string; admin: boolean; provider?: string; monthlyLimit?: number }): User {
    let user = this.findByOidc(input.iss, input.sub);
    if (!user) {
      if (this.users.length >= 500) throw new Error("At most 500 users.");
      let name = input.username;
      for (let i = 2; this.findByName(name); i++) name = `${input.username.slice(0, 28)}-${i}`;
      user = { id: `usr-${crypto.randomBytes(6).toString("hex")}`, username: name, role: "user", passwordHash: "", createdAt: new Date().toISOString(), oidc: { iss: input.iss, sub: input.sub }, ...(input.monthlyLimit ? { monthlyLimit: input.monthlyLimit } : {}) };
      this.users.push(user);
    }
    if (user.disabled) throw new Error("This account is turned off. Ask the service's owner.");
    const o = user.oidc!;
    o.email = input.email;
    if (input.provider) o.provider = input.provider;
    if (input.admin) {
      if (user.role !== "admin") o.adminFromProvider = true;
      user.role = "admin";
    } else if (o.adminFromProvider && user.role === "admin" && this.users.filter((u) => u.role === "admin").length > 1) {
      user.role = "user";
      o.adminFromProvider = false;
    }
    this.persist();
    return user;
  }

  /** temporary: someone else chose this password, so it has to be replaced at the first sign-in */
  create(input: { username?: unknown; password?: unknown; role?: unknown }, opts: { temporary?: boolean } = {}): PublicUser {
    const username = validateUsername(input.username);
    const password = validatePassword(input.password);
    const role: Role = input.role === "admin" ? "admin" : "user";
    if (this.findByName(username)) throw new Error(`User "${username}" already exists.`);
    if (this.users.length >= 500) throw new Error("At most 500 users.");
    const user: User = { id: `usr-${crypto.randomBytes(6).toString("hex")}`, username, role, passwordHash: hashPassword(password), createdAt: new Date().toISOString(), ...(opts.temporary ? { mustChangePassword: true } : {}) };
    this.users.push(user);
    this.persist();
    const { passwordHash: _h, twoStep: _t, ...pub } = user;
    return pub;
  }

  delete(id: string): void {
    const user = this.get(id);
    if (!user) throw new Error("User not found.");
    if (user.role === "admin" && this.users.filter((u) => u.role === "admin").length === 1) throw new Error("Can't delete the last admin.");
    this.users = this.users.filter((u) => u.id !== id);
    this.persist();
  }

  setPassword(id: string, password: unknown, opts: { temporary?: boolean } = {}): void {
    const user = this.get(id);
    if (!user) throw new Error("User not found.");
    const next = validatePassword(password);
    if (user.mustChangePassword && !opts.temporary && verifyPassword(next, user.passwordHash)) throw new Error("Choose a password that's different from the temporary one.");
    user.passwordHash = hashPassword(next);
    // an account that signs in through a provider never types this password, so it can't be held up by it
    user.mustChangePassword = (opts.temporary && !user.oidc) || undefined;
    this.persist();
  }

  /** Turn the second step on (or replace its recovery codes), or off with undefined */
  setTwoStep(id: string, twoStep: User["twoStep"]): void {
    const user = this.get(id);
    if (!user) throw new Error("User not found.");
    user.twoStep = twoStep;
    this.persist();
  }

  /** True for a right code, which is then used up. `open` decrypts the stored secret. */
  useSecondStep(id: string, input: unknown, open: (enc: string) => string): boolean {
    const t = this.get(id)?.twoStep;
    if (!t) return false;
    const code = sixDigits(input);
    if (code) {
      let secret: string;
      try {
        secret = open(t.secretEnc);
      } catch {
        console.warn("[swaparang] A second-step secret can't be decrypted (was SWAPARANG_GATEWAY_SECRET changed?). Recovery codes still work.");
        return false;
      }
      const step = matchCode(secret, code, t.lastStep);
      if (step === undefined) return false;
      t.lastStep = step;
    } else {
      const hash = hashRecovery(input);
      if (!hash || !t.recovery.includes(hash)) return false;
      t.recovery = t.recovery.filter((h) => h !== hash);
    }
    this.persist();
    return true;
  }

  private persist() {
    if (!this.filePath) return;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, users: this.users }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }
}

export const SESSION_COOKIE = "swaparang_sid";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

/**
 * Browser sign-in sessions. With a file path they survive restarts and deploys: the file holds only a
 * SHA-256 of each cookie value (never the value itself), so a copy of it cannot be replayed as a cookie.
 */
export class SessionStore {
  private sessions = new Map<string, { userId: string; expires: number }>();

  constructor(private filePath?: string) {
    if (!filePath || !fs.existsSync(filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as { sessions?: Record<string, { userId: string; expires: number }> };
      const now = Date.now();
      for (const [h, v] of Object.entries(parsed.sessions ?? {})) {
        if (typeof v?.userId === "string" && typeof v.expires === "number" && v.expires > now) this.sessions.set(h, v);
      }
    } catch {
      // A damaged file only signs people out; never block start-up on it
    }
  }

  private static key(token: string): string {
    return crypto.createHash("sha256").update(token).digest("base64url");
  }

  create(userId: string): string {
    const token = crypto.randomBytes(32).toString("base64url");
    this.sessions.set(SessionStore.key(token), { userId, expires: Date.now() + SESSION_TTL_MS });
    if (this.sessions.size > 5000) this.sweep();
    this.persist();
    return token;
  }

  userId(token: string | undefined): string | undefined {
    if (!token) return undefined;
    const k = SessionStore.key(token);
    const s = this.sessions.get(k);
    if (!s) return undefined;
    if (s.expires < Date.now()) {
      this.sessions.delete(k);
      this.persist();
      return undefined;
    }
    return s.userId;
  }

  revoke(token: string | undefined): void {
    if (token && this.sessions.delete(SessionStore.key(token))) this.persist();
  }

  /** Log a user out everywhere, optionally keeping one session (the one changing its own password). */
  revokeUser(userId: string, keep?: string): void {
    const keepKey = keep ? SessionStore.key(keep) : undefined;
    let changed = false;
    for (const [k, s] of this.sessions) {
      if (s.userId === userId && k !== keepKey) {
        this.sessions.delete(k);
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  private sweep() {
    const now = Date.now();
    for (const [k, s] of this.sessions) if (s.expires < now) this.sessions.delete(k);
  }

  private persist() {
    if (!this.filePath) return;
    this.sweep();
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, sessions: Object.fromEntries(this.sessions) }), { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }
}

export function sessionCookie(token: string, secure: boolean): string {
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${secure ? "; Secure" : ""}`;
}

export function clearedSessionCookie(): string {
  return `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/** Requests per client per minute (fixed window), so one client can't flood the server. */
export class RequestLimiter {
  private hits = new Map<string, { count: number; window: number }>();
  constructor(private readonly perMinute: number) {}

  /** True when this request is allowed. */
  allow(client: string, now = Date.now()): boolean {
    const window = Math.floor(now / 60_000);
    const h = this.hits.get(client);
    if (!h || h.window !== window) {
      if (this.hits.size > 50_000) for (const [k, v] of this.hits) if (v.window !== window) this.hits.delete(k);
      this.hits.set(client, { count: 1, window });
      return true;
    }
    h.count++;
    return h.count <= this.perMinute;
  }
}

/**
 * Slows guessing: after 5 failures a name is locked for a minute. With `maxLockMs`, each further lock is
 * twice as long up to that, until a success: six digits are few enough to guess at 5 a minute.
 */
export class LoginThrottle {
  private fails = new Map<string, { count: number; until: number; locks: number }>();
  constructor(private readonly maxLockMs = 60_000) {}

  lockedFor(username: string): number {
    const f = this.fails.get(username.toLowerCase());
    return f && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 1000) : 0;
  }

  fail(username: string): void {
    const key = username.toLowerCase();
    const f = this.fails.get(key) ?? { count: 0, until: 0, locks: 0 };
    f.count++;
    if (f.count >= 5) {
      f.until = Date.now() + Math.min(this.maxLockMs, 60_000 * 2 ** f.locks++);
      f.count = 0;
    }
    this.fails.set(key, f);
    if (this.fails.size > 10_000) this.fails.clear();
  }

  succeed(username: string): void {
    this.fails.delete(username.toLowerCase());
  }
}
