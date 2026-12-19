// SPDX-License-Identifier: AGPL-3.0-only
import { withoutEscapes } from "./escapes.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AuditEntry, HandlingMode } from "./types.js";

export interface VaultRecord {
  real: string;
  fake: string;
  concept: string;
  handling: HandlingMode;
}

export function hmacKey(secret: string, input: string): string {
  return crypto.createHmac("sha256", secret).update(input).digest("hex");
}

export function normalizeTokenForLookup(token: string): string {
  return token
    .trim()
    .replace(/['’]s\b/gi, "")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

export function stripDigitsPunct(token: string): string {
  return token.replace(/[^a-z0-9]/gi, "").toLowerCase();
}

/** The words and numbers of three characters or more that values are looked up by */
export const valueTokens = (text: string): string[] => tokensInText(text);

/** Words of a text to look values up by; "Asha" is found in the code text "\\nAsha" too */
function tokensInText(text: string): string[] {
  const toks = extractAlnumTokens(text);
  const plain = withoutEscapes(text);
  return plain === text ? toks : toks.concat(extractAlnumTokens(plain));
}

function extractAlnumTokens(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9]{3,}|[\u0900-\u0963\u0970-\u097F]{3,}/g) ?? [];
}

/** Vault file format 2: scrypt-derived key with per-file salt; header bound as GCM AAD. */
export const VAULT_FILE_VERSION = 2;

export interface VaultKdfParams {
  name: "scrypt";
  N: number;
  r: number;
  p: number;
  salt: string;
}

// OWASP-recommended scrypt cost (≈128 MiB, a few hundred ms). Paid once per process, not per save.
const SCRYPT_DEFAULTS = { N: 2 ** 17, r: 8, p: 1 } as const;

export interface VaultOptions {
  salt?: string;
  persistPath?: string;
  persistPassphrase?: string;
  /** Previous passphrase, used once to open the file and re-encrypt it under persistPassphrase */
  persistOldPassphrase?: string;
}

/** Vault type of a person's short name ("Priya" of "Priya Sharma") and the matching word of their stand-in */
export const NAME_PART = "PersonNamePart";

export class Vault {
  public salt: string;
  /** Goes up whenever known values are dropped, so work based on them is done again */
  public resets = 0;
  public epoch: string;
  private realToRecord = new Map<string, VaultRecord>();
  /** Every real value in the vault, any type (lower-cased): a fake must never be one of them */
  private realValues = new Set<string>();
  /** The first record of each real value exactly as written, whatever its type */
  private firstOf = new Map<string, VaultRecord>();
  private fakeToRecord = new Map<string, VaultRecord>();
  private normalizedFakeIndex = new Map<string, VaultRecord[]>();
  private compactFakeIndex = new Map<string, VaultRecord[]>();
  private realTokenIndex = new Map<string, VaultRecord[]>();
  private realTokenFallback: VaultRecord[] = [];
  private fakeTokenIndex = new Map<string, VaultRecord[]>();
  private fakeTokenFallback: VaultRecord[] = [];
  private persistPath?: string;
  private persistPassphrase?: string;
  private cachedRealsLongest: VaultRecord[] | null = null;
  private cachedFakesLongest: VaultRecord[] | null = null;
  private cachedOpenMasqVault: Record<string, string> | null = null;
  private batchDepth = 0;
  private dirtyPersist = false;
  private fileKdf?: VaultKdfParams;
  private cachedFileKey?: { id: string; passphrase: string; key: Buffer };
  /** True when the loaded file used the legacy unsalted SHA-256 key (rewritten on load) */
  public migratedFromLegacy = false;
  /** True when the file opened with persistOldPassphrase and was re-saved under persistPassphrase */
  public rotatedPassphrase = false;

  constructor(opts?: VaultOptions) {
    this.salt = opts?.salt ?? crypto.randomBytes(16).toString("hex");
    this.epoch = crypto.randomBytes(8).toString("hex");
    this.persistPath = opts?.persistPath;
    this.persistPassphrase = opts?.persistPassphrase;
    if (this.persistPath && this.persistPassphrase && fs.existsSync(this.persistPath)) {
      let rotated = false;
      try {
        this.loadEncrypted(this.persistPath, this.persistPassphrase);
      } catch (err) {
        // Passphrase rotation: open with the old passphrase once, then re-save under the new one
        const old = opts?.persistOldPassphrase;
        if (!old || old === this.persistPassphrase) throw err;
        try {
          this.loadEncrypted(this.persistPath, old);
        } catch {
          throw new Error(
            `Vault decryption failed for ${this.persistPath} with both SWAPARANG_VAULT_PASSPHRASE and SWAPARANG_VAULT_OLD_PASSPHRASE`
          );
        }
        this.fileKdf = undefined; // new passphrase gets a fresh KDF salt
        this.cachedFileKey = undefined;
        rotated = true;
      }
      if (this.migratedFromLegacy || rotated) {
        this.saveEncrypted(this.persistPath, this.persistPassphrase);
        this.rotatedPassphrase = rotated;
        console.warn(
          `[swaparang] Vault ${this.persistPath} re-encrypted` +
            (rotated ? " under the new passphrase — remove SWAPARANG_VAULT_OLD_PASSPHRASE now" : "") +
            (this.migratedFromLegacy ? " (migrated from legacy SHA-256 key to scrypt)" : "") +
            "."
        );
      }
    }
  }

  private realKey(concept: string, real: string): string {
    // One phone number written two ways ("+91 98350 12320", "+919835012320") is one value:
    // key it by its digits so both get the same stand-in
    const digits = concept === "Phone" ? real.replace(/\D/g, "") : "";
    return hmacKey(this.salt, `${concept}::${digits.length >= 7 ? digits : real}`);
  }

  getByReal(concept: string, real: string): VaultRecord | undefined {
    return this.realToRecord.get(this.realKey(concept, real));
  }

  /** Mark values about to be cloaked as real, so no fake chosen earlier in the same table can equal them */
  reserveReals(values: Iterable<string>): void {
    for (const v of values) {
      const k = v.trim().toLowerCase();
      if (k.length >= 3) this.realValues.add(k);
    }
  }

  /** True when this text is a real value already in the vault (of any type) */
  isKnownReal(value: string): boolean {
    return this.realValues.has(value.trim().toLowerCase());
  }

  /** What this exact value is replaced by already, under any type */
  knownAs(real: string): VaultRecord | undefined {
    return this.firstOf.get(real);
  }

  hasFake(fake: string): boolean {
    return this.fakeToRecord.has(fake);
  }

  getByFake(fake: string): VaultRecord | undefined {
    return this.fakeToRecord.get(fake);
  }

  /**
   * Lookup supporting exact match + Variant 2 hybrid normalized/punctuation-stripped fallback.
   */
  lookupFakeHybrid(token: string): { record?: VaultRecord; matchType?: "exact" | "normalized" | "fuzzy" } {
    const exact = this.fakeToRecord.get(token);
    if (exact) return { record: exact, matchType: "exact" };

    const norm = normalizeTokenForLookup(token);
    const normHits = this.normalizedFakeIndex.get(norm);
    if (normHits && normHits.length === 1) {
      return { record: normHits[0], matchType: "normalized" };
    }

    const compact = stripDigitsPunct(token);
    if (compact.length >= 6) {
      const compactHits = this.compactFakeIndex.get(compact);
      if (compactHits && compactHits.length === 1) {
        return { record: compactHits[0], matchType: "fuzzy" };
      }
    }
    return {};
  }

  private indexRecordTokens(record: VaultRecord): void {
    const realToks = extractAlnumTokens(record.real);
    if (realToks.length === 0) {
      this.realTokenFallback.push(record);
    } else {
      // Pick the token with fewest existing bucket entries (minimizes candidate collisions like "india" or "singh")
      let bestTok = realToks[0];
      let bestLen = this.realTokenIndex.get(bestTok)?.length ?? 0;
      for (let i = 1; i < realToks.length; i++) {
        const t = realToks[i];
        const l = this.realTokenIndex.get(t)?.length ?? 0;
        if (l < bestLen || (l === bestLen && t.length > bestTok.length)) {
          bestTok = t;
          bestLen = l;
        }
      }
      const arr = this.realTokenIndex.get(bestTok) ?? [];
      arr.push(record);
      this.realTokenIndex.set(bestTok, arr);
    }

    const fakeToks = extractAlnumTokens(record.fake);
    if (fakeToks.length === 0) {
      this.fakeTokenFallback.push(record);
    } else {
      let bestFakeTok = fakeToks[0];
      let bestFakeLen = this.fakeTokenIndex.get(bestFakeTok)?.length ?? 0;
      for (let i = 1; i < fakeToks.length; i++) {
        const t = fakeToks[i];
        const l = this.fakeTokenIndex.get(t)?.length ?? 0;
        if (l < bestFakeLen || (l === bestFakeLen && t.length > bestFakeTok.length)) {
          bestFakeTok = t;
          bestFakeLen = l;
        }
      }
      const arr = this.fakeTokenIndex.get(bestFakeTok) ?? [];
      arr.push(record);
      this.fakeTokenIndex.set(bestFakeTok, arr);
    }
  }

  /** Return candidate VaultRecords (longest-first) whose real value could appear in `text`. */
  findCandidateRealsForText(text: string): VaultRecord[] {
    if (this.realToRecord.size <= 64) {
      return this.allRealsLongestFirst();
    }
    const toks = tokensInText(text);
    const seen = new Set<VaultRecord>();
    for (const r of this.realTokenFallback) seen.add(r);
    for (const tok of toks) {
      const bucket = this.realTokenIndex.get(tok);
      if (bucket) {
        for (const r of bucket) seen.add(r);
      }
    }
    return Array.from(seen).sort((a, b) => b.real.length - a.real.length);
  }

  /** Return candidate VaultRecords (longest-first) whose fake value could appear in `text`. */
  findCandidateFakesForText(text: string): VaultRecord[] {
    if (this.fakeToRecord.size <= 64) {
      return this.allFakesLongestFirst();
    }
    const toks = tokensInText(text);
    const seen = new Set<VaultRecord>();
    for (const r of this.fakeTokenFallback) seen.add(r);
    for (const tok of toks) {
      const bucket = this.fakeTokenIndex.get(tok);
      if (bucket) {
        for (const r of bucket) seen.add(r);
      }
    }
    return Array.from(seen).sort((a, b) => b.fake.length - a.fake.length);
  }

  put(real: string, fake: string, concept: string, handling: HandlingMode): VaultRecord {
    const rKey = this.realKey(concept, real);
    const existingReal = this.realToRecord.get(rKey);
    if (existingReal) {
      return existingReal;
    }

    const existingFake = this.fakeToRecord.get(fake);
    if (existingFake && (existingFake.real !== real || existingFake.concept !== concept)) {
      throw new Error(`Vault collision detected for fake token (${concept})`);
    }

    const record: VaultRecord = { real, fake, concept, handling };
    this.realToRecord.set(rKey, record);
    this.realValues.add(real.trim().toLowerCase());
    this.fakeToRecord.set(fake, record);
    if (handling === "replace" && !this.firstOf.has(real)) this.firstOf.set(real, record);

    const norm = normalizeTokenForLookup(fake);
    const normArr = this.normalizedFakeIndex.get(norm) ?? [];
    normArr.push(record);
    this.normalizedFakeIndex.set(norm, normArr);

    const compact = stripDigitsPunct(fake);
    if (compact.length >= 4) {
      const compArr = this.compactFakeIndex.get(compact) ?? [];
      compArr.push(record);
      this.compactFakeIndex.set(compact, compArr);
    }
    this.indexRecordTokens(record);

    this.cachedRealsLongest = null;
    this.cachedFakesLongest = null;
    this.cachedOpenMasqVault = null;

    if (this.persistPath && this.persistPassphrase) {
      if (this.batchDepth > 0) {
        this.dirtyPersist = true;
      } else {
        this.saveEncrypted(this.persistPath, this.persistPassphrase);
      }
    }

    return record;
  }

  /** Defer encrypted disk persistence until the enclosing batch ends. */
  beginBatch(): void {
    this.batchDepth++;
  }

  /**
   * Flush deferred encrypted persistence once the outermost batch completes; with `now`, also while another
   * request's batch is still open (its own values must be on disk before a request is sent on).
   */
  endBatch(now = false): void {
    if (this.batchDepth > 0) this.batchDepth--;
    if ((now || this.batchDepth === 0) && this.dirtyPersist && this.persistPath && this.persistPassphrase) {
      this.dirtyPersist = false;
      this.saveEncrypted(this.persistPath, this.persistPassphrase);
    }
  }

  /** Real values learned after the first `n`, in order */
  realsSince(n: number): string[] {
    const out: string[] = [];
    let i = 0;
    for (const r of this.realToRecord.values()) if (i++ >= n) out.push(r.real);
    return out;
  }

  allRecords(): VaultRecord[] {
    return Array.from(this.realToRecord.values());
  }

  /**
   * Drop every entry whose real value is this text (any type, case ignored), e.g. a word a model
   * wrongly took for a name. Other entries keep their fakes. Returns how many entries were dropped.
   */
  forget(value: string): number {
    const k = value.trim().toLowerCase();
    const all = this.allRecords();
    const dropped = all.filter((r) => r.real.trim().toLowerCase() === k);
    // a person's short name goes with the person
    const words = new Set(dropped.flatMap((r) => r.fake.split(/\s+/)));
    const gone = new Set(dropped);
    const keep = all.filter((r) => !gone.has(r) && !(r.concept === NAME_PART && words.has(r.fake)));
    if (!k || keep.length === all.length) return 0;
    this.resets++;
    this.realToRecord.clear();
    this.realValues.clear();
    this.firstOf.clear();
    this.fakeToRecord.clear();
    this.normalizedFakeIndex.clear();
    this.compactFakeIndex.clear();
    this.realTokenIndex.clear();
    this.realTokenFallback = [];
    this.fakeTokenIndex.clear();
    this.fakeTokenFallback = [];
    this.beginBatch();
    try {
      for (const r of keep) this.put(r.real, r.fake, r.concept, r.handling);
      this.cachedRealsLongest = null;
      this.cachedFakesLongest = null;
      this.cachedOpenMasqVault = null;
      if (this.persistPath && this.persistPassphrase) this.dirtyPersist = true;
    } finally {
      this.endBatch();
    }
    return all.length - keep.length;
  }

  allFakesLongestFirst(): VaultRecord[] {
    if (!this.cachedFakesLongest) {
      this.cachedFakesLongest = this.allRecords().sort((a, b) => b.fake.length - a.fake.length);
    }
    return this.cachedFakesLongest;
  }

  allRealsLongestFirst(): VaultRecord[] {
    if (!this.cachedRealsLongest) {
      this.cachedRealsLongest = this.allRecords().sort((a, b) => b.real.length - a.real.length);
    }
    return this.cachedRealsLongest;
  }

  getOpenMasqVault(): Record<string, string> {
    if (!this.cachedOpenMasqVault) {
      const map: Record<string, string> = {};
      for (const rec of this.realToRecord.values()) {
        map[rec.fake] = rec.real;
      }
      this.cachedOpenMasqVault = map;
    }
    return this.cachedOpenMasqVault;
  }

  size(): number {
    return this.realToRecord.size;
  }

  clear(): void {
    this.resets++;
    this.realToRecord.clear();
    this.realValues.clear();
    this.firstOf.clear();
    this.fakeToRecord.clear();
    this.normalizedFakeIndex.clear();
    this.compactFakeIndex.clear();
    this.realTokenIndex.clear();
    this.realTokenFallback = [];
    this.fakeTokenIndex.clear();
    this.fakeTokenFallback = [];
    this.cachedRealsLongest = null;
    this.cachedFakesLongest = null;
    this.cachedOpenMasqVault = null;
    this.dirtyPersist = false;
    this.epoch = crypto.randomBytes(8).toString("hex");
    this.fileKdf = undefined; // next file gets a fresh KDF salt
    if (this.persistPath && fs.existsSync(this.persistPath)) {
      try {
        fs.unlinkSync(this.persistPath);
      } catch {
        // ignore
      }
    }
  }

  /**
   * Optional AES-256-GCM persisted vault for Docker / enterprise shared-vault mode.
   */
  /** Derive (once) and cache the file key for the current KDF salt/params. */
  private fileKey(passphrase: string, kdf: VaultKdfParams): Buffer {
    const cacheId = `${kdf.salt}:${kdf.N}:${kdf.r}:${kdf.p}`;
    if (!this.cachedFileKey || this.cachedFileKey.id !== cacheId || this.cachedFileKey.passphrase !== passphrase) {
      const key = crypto.scryptSync(passphrase, Buffer.from(kdf.salt, "hex"), 32, {
        N: kdf.N,
        r: kdf.r,
        p: kdf.p,
        maxmem: 256 * kdf.N * kdf.r + 1024 * 1024
      });
      this.cachedFileKey = { id: cacheId, passphrase, key };
    }
    return this.cachedFileKey.key;
  }

  saveEncrypted(filePath: string, passphrase: string): void {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    // Fresh random KDF salt per vault file; the derived key is cached so per-put saves stay cheap
    this.fileKdf ??= { name: "scrypt", ...SCRYPT_DEFAULTS, salt: crypto.randomBytes(16).toString("hex") };
    const header = { v: VAULT_FILE_VERSION, alg: "aes-256-gcm" as const, kdf: this.fileKdf };
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.fileKey(passphrase, this.fileKdf), iv);
    // Header is authenticated (AAD): KDF params / version can't be swapped without failing decryption
    cipher.setAAD(Buffer.from(JSON.stringify(header), "utf8"));
    const payload = JSON.stringify({
      salt: this.salt,
      epoch: this.epoch,
      records: this.allRecords()
    });
    const encrypted = Buffer.concat([cipher.update(payload, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    const body = JSON.stringify({
      ...header,
      iv: iv.toString("hex"),
      tag: tag.toString("hex"),
      ciphertext: encrypted.toString("hex")
    });
    // Atomic replace: a crash mid-write never leaves a truncated (unrecoverable) vault
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, body, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  }

  /**
   * Load an encrypted vault. Legacy files (key = SHA-256(passphrase), no KDF) are decrypted once
   * and immediately rewritten in the scrypt format. Throws on a wrong passphrase or a corrupt
   * file rather than starting an empty vault that would later overwrite it.
   */
  loadEncrypted(filePath: string, passphrase: string): void {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
      v?: number;
      alg?: string;
      kdf?: VaultKdfParams;
      iv: string;
      tag: string;
      ciphertext: string;
    };
    const legacy = raw.kdf === undefined;
    let decrypted: string;
    try {
      let key: Buffer;
      if (legacy) {
        key = crypto.createHash("sha256").update(passphrase).digest();
      } else {
        const kdf = raw.kdf!;
        // Bound params from the file so a crafted vault can't demand unbounded CPU/memory
        if (
          kdf.name !== "scrypt" ||
          !/^[0-9a-f]{32,128}$/.test(kdf.salt) ||
          !Number.isInteger(kdf.N) || kdf.N < 2 ** 14 || kdf.N > 2 ** 20 || (kdf.N & (kdf.N - 1)) !== 0 ||
          !Number.isInteger(kdf.r) || kdf.r < 8 || kdf.r > 16 ||
          !Number.isInteger(kdf.p) || kdf.p < 1 || kdf.p > 4
        ) {
          throw new Error("unsupported or out-of-range KDF parameters");
        }
        key = this.fileKey(passphrase, kdf);
      }
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(raw.iv, "hex"));
      if (!legacy) {
        decipher.setAAD(Buffer.from(JSON.stringify({ v: raw.v, alg: raw.alg, kdf: raw.kdf }), "utf8"));
      }
      decipher.setAuthTag(Buffer.from(raw.tag, "hex"));
      decrypted = Buffer.concat([
        decipher.update(Buffer.from(raw.ciphertext, "hex")),
        decipher.final()
      ]).toString("utf8");
      if (!legacy) this.fileKdf = raw.kdf;
    } catch (err) {
      throw new Error(
        `Vault decryption failed for ${filePath}: wrong SWAPARANG_VAULT_PASSPHRASE or corrupted file (${(err as Error).message})`
      );
    }
    this.migratedFromLegacy = legacy;
    const parsed = JSON.parse(decrypted) as { salt: string; epoch: string; records: VaultRecord[] };
    this.salt = parsed.salt;
    this.epoch = parsed.epoch;
    this.realToRecord.clear();
    this.realValues.clear();
    this.firstOf.clear();
    this.fakeToRecord.clear();
    this.normalizedFakeIndex.clear();
    this.compactFakeIndex.clear();
    this.realTokenIndex.clear();
    this.realTokenFallback = [];
    this.fakeTokenIndex.clear();
    this.fakeTokenFallback = [];
    this.cachedRealsLongest = null;
    this.cachedFakesLongest = null;
    this.cachedOpenMasqVault = null;
    for (const r of parsed.records) {
      const rKey = this.realKey(r.concept, r.real);
      this.realToRecord.set(rKey, r);
      this.realValues.add(r.real.trim().toLowerCase());
      this.fakeToRecord.set(r.fake, r);
      const norm = normalizeTokenForLookup(r.fake);
      const normArr = this.normalizedFakeIndex.get(norm) ?? [];
      normArr.push(r);
      this.normalizedFakeIndex.set(norm, normArr);
      const compact = stripDigitsPunct(r.fake);
      if (compact.length >= 4) {
        const compArr = this.compactFakeIndex.get(compact) ?? [];
        compArr.push(r);
        this.compactFakeIndex.set(compact, compArr);
      }
      this.indexRecordTokens(r);
    }
  }
}

interface CacheEntry<T> {
  key: string;
  epoch: string;
  value: T;
  expiresAt: number;
  entities?: string[];
  vector?: Map<string, number>;
  /** What the answer was computed from (rows, roll-ups, model); a semantic hit must match it */
  fingerprint?: string;
}

export class TtlCache<T> {
  private map = new Map<string, CacheEntry<T>>();
  constructor(private ttlMs: number, private maxEntries = 200) {}

  get(key: string, epoch: string): T | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (entry.epoch !== epoch || Date.now() > entry.expiresAt) {
      this.map.delete(key);
      return undefined;
    }
    // LRU touch
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key: string, epoch: string, value: T, meta?: { entities?: string[]; vector?: Map<string, number>; fingerprint?: string }): void {
    if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest) this.map.delete(oldest);
    }
    this.map.set(key, {
      key,
      epoch,
      value,
      expiresAt: Date.now() + this.ttlMs,
      entities: meta?.entities,
      vector: meta?.vector,
      fingerprint: meta?.fingerprint
    });
  }

  entriesForEpoch(epoch: string): CacheEntry<T>[] {
    const now = Date.now();
    const out: CacheEntry<T>[] = [];
    for (const [k, v] of this.map.entries()) {
      if (v.epoch !== epoch || now > v.expiresAt) {
        this.map.delete(k);
        continue;
      }
      out.push(v);
    }
    return out;
  }

  clear(): void {
    this.map.clear();
  }

  size(): number {
    return this.map.size;
  }
}

export class AuditLog {
  private entries: AuditEntry[] = [];

  record(entry: AuditEntry): void {
    this.entries.push(entry);
  }

  all(): AuditEntry[] {
    return [...this.entries];
  }

  /**
   * Aggregated summary per column/concept/chunk to keep logs compact and value-free.
   */
  aggregated(): AuditEntry[] {
    const grouped = new Map<string, AuditEntry>();
    for (const e of this.entries) {
      const k = `${e.chunk}::${e.column ?? ""}::${e.concept}::${e.handling}::${e.method}`;
      const existing = grouped.get(k);
      if (!existing) {
        grouped.set(k, { ...e });
      } else {
        existing.rowsAffected += e.rowsAffected;
        existing.timestamp = e.timestamp;
      }
    }
    return Array.from(grouped.values());
  }

  clear(): void {
    this.entries = [];
  }

  /**
   * Fail-closed serialization: throws if any real or fake vault value appears inside the audit log.
   */
  toJson(vault: Vault): string {
    const serialized = JSON.stringify(this.aggregated());
    const lower = serialized.toLowerCase();
    for (const rec of vault.allRecords()) {
      if (rec.real.length >= 4 && lower.includes(rec.real.toLowerCase())) {
        throw new Error("AuditLog privacy violation: real value leaked into audit log");
      }
      if (rec.fake.length >= 4 && lower.includes(rec.fake.toLowerCase())) {
        throw new Error("AuditLog privacy violation: fake value leaked into audit log");
      }
    }
    return serialized;
  }
}

export class SwaparangState {
  public vault: Vault;
  public promptCache: TtlCache<string>;
  public answerCache: TtlCache<string>;
  public audit: AuditLog;

  constructor(opts?: VaultOptions) {
    this.vault = new Vault(opts);
    this.promptCache = new TtlCache<string>(5 * 60 * 1000, 200); // 5 min
    this.answerCache = new TtlCache<string>(60 * 60 * 1000, 200); // 1 hour
    this.audit = new AuditLog();
  }

  clearAll(): void {
    this.vault.clear();
    this.promptCache.clear();
    this.answerCache.clear();
    this.audit.clear();
  }
}
