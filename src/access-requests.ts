// SPDX-License-Identifier: AGPL-3.0-only
// Requests for an account from the public front page: an email address and an optional note. Encrypted on
// disk, readable by admins only, deleted when answered or after 90 days. Nothing is emailed from here.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface AccessRequest {
  id: string;
  at: string;
  email: string;
  note: string;
}

export interface AccessRequestOptions {
  /** where requests are kept; without it they live in memory */
  filePath?: string;
  /** encrypts the file (at least 16 characters); without it a random key is kept next to the file */
  secret?: string;
  now?: () => number;
  /** requests kept at once */
  max?: number;
  /** requests one address may send a day */
  perIpPerDay?: number;
}

export const ACCESS_REQUEST_DAYS = 90;
const DAY = 86_400_000;
const EMAIL_MAX = 254;
export const NOTE_MAX = 1000;

/** A plausible address, or undefined. Deliberately loose: a person reads it and writes to it. */
export function cleanEmail(v: unknown): string | undefined {
  const s = typeof v === "string" ? v.trim() : "";
  if (s.length < 6 || s.length > EMAIL_MAX || /[\s<>"'`,;:()\\\p{C}]/u.test(s)) return undefined;
  const at = s.indexOf("@");
  const host = s.slice(at + 1);
  return at > 0 && at <= 64 && at === s.lastIndexOf("@") && host.includes(".") && !host.startsWith(".") && !host.endsWith(".") && !host.includes("..") ? s : undefined;
}

export type AddResult = "ok" | "bad-email" | "too-many" | "full";

export class AccessRequests {
  private items: AccessRequest[] = [];
  private byIp = new Map<string, { day: number; n: number }>();
  private key: Buffer;

  constructor(private opts: AccessRequestOptions = {}) {
    this.key = this.loadKey();
    const f = opts.filePath;
    if (!f || !fs.existsSync(f)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(f, "utf8"));
      const d = crypto.createDecipheriv("aes-256-gcm", this.key, Buffer.from(raw.iv, "base64"), { authTagLength: 16 });
      d.setAuthTag(Buffer.from(raw.tag, "base64"));
      this.items = JSON.parse(Buffer.concat([d.update(Buffer.from(raw.body, "base64")), d.final()]).toString("utf8"));
    } catch (e) {
      throw new Error(`Could not read access requests ${f}: ${(e as Error).message}`);
    }
  }

  private now() {
    return this.opts.now?.() ?? Date.now();
  }

  private loadKey(): Buffer {
    const { filePath, secret } = this.opts;
    if (secret && secret.length >= 16) return crypto.scryptSync(secret, "cloak-access-requests-v1", 32);
    if (!filePath) return crypto.randomBytes(32);
    const keyFile = path.join(path.dirname(filePath), "access-requests.key");
    fs.mkdirSync(path.dirname(keyFile), { recursive: true });
    const fresh = crypto.randomBytes(32);
    try {
      fs.writeFileSync(keyFile, fresh.toString("hex"), { mode: 0o600, flag: "wx" }); // only if there is none yet
      return fresh;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const key = Buffer.from(fs.readFileSync(keyFile, "utf8").trim(), "hex");
    if (key.length !== 32) throw new Error(`${keyFile} is not a 32-byte hex key.`);
    return key;
  }

  private save() {
    const f = this.opts.filePath;
    if (!f) return;
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv("aes-256-gcm", this.key, iv, { authTagLength: 16 });
    const body = Buffer.concat([c.update(JSON.stringify(this.items), "utf8"), c.final()]);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, alg: "aes-256-gcm", iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), body: body.toString("base64") }), { mode: 0o600 });
    fs.renameSync(tmp, f);
  }

  /** delete requests past their 90 days, on disk too */
  sweep() {
    const kept = this.items.filter((i) => Date.parse(i.at) > this.now() - ACCESS_REQUEST_DAYS * DAY);
    if (kept.length === this.items.length) return;
    this.items = kept;
    this.save();
  }

  add(input: { email?: unknown; note?: unknown }, ip: string): AddResult {
    const email = cleanEmail(input.email);
    if (!email) return "bad-email";
    const day = Math.floor(this.now() / DAY);
    if (this.byIp.size > 10_000) for (const [k, v] of this.byIp) if (v.day !== day) this.byIp.delete(k);
    const seen = this.byIp.get(ip);
    const n = seen?.day === day ? seen.n : 0;
    if (n >= (this.opts.perIpPerDay ?? 5)) return "too-many";
    this.sweep();
    const note = typeof input.note === "string" ? input.note.replace(/[^\P{C}\n]/gu, " ").trim().slice(0, NOTE_MAX) : "";
    // Asked before: the first request stands. The asker isn't told, so the form can't be used to find out
    // who asked, and nobody can rewrite someone else's note.
    const known = this.items.some((i) => i.email.toLowerCase() === email.toLowerCase());
    if (!known && this.items.length >= (this.opts.max ?? 1000)) return "full";
    this.byIp.set(ip, { day, n: n + 1 });
    if (!known) {
      this.items.push({ id: crypto.randomUUID(), at: new Date(this.now()).toISOString(), email, note });
      this.save();
    }
    return "ok";
  }

  /** newest first */
  list(): AccessRequest[] {
    this.sweep();
    return [...this.items].reverse();
  }

  remove(id: string): boolean {
    const kept = this.items.filter((i) => i.id !== id);
    if (kept.length === this.items.length) return false;
    this.items = kept;
    this.save();
    return true;
  }
}
