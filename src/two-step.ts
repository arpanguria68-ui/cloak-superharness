// SPDX-License-Identifier: AGPL-3.0-only
import crypto from "node:crypto";

/**
 * The second step at sign-in: a 6-digit code from an authenticator app (TOTP, RFC 6238: SHA-1, 30 s),
 * or one of ten single-use recovery codes. No service is involved and nothing is sent anywhere.
 */

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const STEP_S = 30;

export function base32(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of buf) {
    value = (value << 8) | b;
    for (bits += 8; bits >= 5; bits -= 5) out += B32[(value >>> (bits - 5)) & 31];
    value &= (1 << bits) - 1;
  }
  return bits ? out + B32[(value << (5 - bits)) & 31] : out;
}

export function unbase32(text: string): Buffer {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const c of text) {
    value = (value << 5) | B32.indexOf(c);
    if ((bits += 5) >= 8) out.push((value >>> (bits -= 8)) & 255);
    value &= (1 << bits) - 1;
  }
  return Buffer.from(out);
}

export const newSecret = () => base32(crypto.randomBytes(20));
export const stepAt = (ms: number) => Math.floor(ms / 1000 / STEP_S);

export function codeAt(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = crypto.createHmac("sha1", unbase32(secret)).update(counter).digest();
  return String((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

const same = (a: string, b: string) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Digits only: "123 456" is how the apps show it. undefined when it isn't a 6-digit code at all. */
export function sixDigits(input: unknown): string | undefined {
  const t = typeof input === "string" ? input.replace(/[\s-]/g, "") : "";
  return /^[0-9]{6}$/.test(t) ? t : undefined;
}

/**
 * The time step a code belongs to, or undefined. One step either side is allowed for clocks that differ;
 * a step at or before `after` is refused, so a code that was seen being typed can't be used again.
 */
export function matchCode(secret: string, code: string, after = 0, now = Date.now()): number | undefined {
  const at = stepAt(now);
  for (const step of [at, at - 1, at + 1]) if (step > after && same(codeAt(secret, step), code)) return step;
  return undefined;
}

/** Ten codes of 50 random bits: enough that a plain hash can't be guessed back */
export function newRecoveryCodes(): string[] {
  return Array.from({ length: 10 }, () => base32(crypto.randomBytes(7)).slice(0, 10).toLowerCase().replace(/^(.{5})/, "$1-"));
}

export function hashRecovery(input: unknown): string | undefined {
  const t = typeof input === "string" ? input.slice(0, 40).replace(/[\s-]/g, "").toUpperCase() : "";
  return /^[A-Z2-7]{10}$/.test(t) ? crypto.createHash("sha256").update(`swaparang-recovery:${t}`).digest("hex") : undefined;
}

export const setupUri = (username: string, secret: string) => `otpauth://totp/Swaparang:${encodeURIComponent(username)}?secret=${secret}&issuer=Swaparang`;

// ---------- QR code ----------

/** Multiply in GF(256) with the QR polynomial */
function gf(a: number, b: number): number {
  let r = 0;
  for (; b; b >>= 1) {
    if (b & 1) r ^= a;
    a = (a << 1) ^ (a & 128 ? 0x11d : 0);
  }
  return r;
}

function errorCodewords(data: number[], n: number): number[] {
  let gen = [1];
  for (let i = 0, root = 1; i < n; i++, root = gf(root, 2)) {
    const next = [...gen, 0];
    for (let j = 0; j < gen.length; j++) next[j + 1] ^= gf(gen[j], root);
    gen = next;
  }
  const rem = [...data, ...new Array<number>(n).fill(0)];
  for (let i = 0; i < data.length; i++) {
    const f = rem[i];
    if (f) for (let j = 0; j < gen.length; j++) rem[i + j] ^= gf(gen[j], f);
  }
  return rem.slice(data.length);
}

/**
 * A QR code as an SVG path on a 41 x 41 grid. One size only (version 6, level L, mask 0): it holds 134
 * bytes, and a setup link is at most 114. Drawn here so the secret never passes through another service.
 */
export function qrPath(text: string): { size: number; path: string } {
  const bytes = Buffer.from(text);
  if (bytes.length > 134) throw new Error("Too long for this QR code.");
  const bitsIn = [4, 8].flatMap((len, i) => [...(i ? bytes.length : 4).toString(2).padStart(len, "0")]);
  for (const b of bytes) bitsIn.push(...b.toString(2).padStart(8, "0"));
  bitsIn.push(..."0000");
  const data: number[] = [];
  for (let i = 0; i < bitsIn.length; i += 8) data.push(parseInt(bitsIn.slice(i, i + 8).join(""), 2));
  for (let pad = 0xec; data.length < 136; pad ^= 0xec ^ 0x11) data.push(pad);
  const blocks = [data.slice(0, 68), data.slice(68)];
  const ec = blocks.map((b) => errorCodewords(b, 18));
  const all: number[] = [];
  for (let i = 0; i < 68; i++) for (const b of blocks) all.push(b[i]);
  for (let i = 0; i < 18; i++) for (const e of ec) all.push(e[i]);

  const size = 41;
  const grid: (boolean | undefined)[][] = Array.from({ length: size }, () => new Array<boolean | undefined>(size).fill(undefined));
  const finder = (r0: number, c0: number) => {
    for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++) {
      if (grid[r0 + r] === undefined || c0 + c < 0 || c0 + c >= size) continue;
      const ring = Math.max(Math.abs(r - 3), Math.abs(c - 3));
      grid[r0 + r][c0 + c] = ring !== 2 && ring !== 4;
    }
  };
  finder(0, 0);
  finder(0, size - 7);
  finder(size - 7, 0);
  for (let r = -2; r <= 2; r++) for (let c = -2; c <= 2; c++) grid[34 + r][34 + c] = Math.max(Math.abs(r), Math.abs(c)) !== 1;
  for (let i = 8; i < size - 8; i++) grid[6][i] = grid[i][6] = i % 2 === 0;
  // format bits for level L, mask 0
  const format = [..."111011111000100"].map((b) => b === "1");
  const near = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
  format.forEach((on, i) => {
    grid[near[i][0]][near[i][1]] = on;
    if (i < 7) grid[size - 1 - i][8] = on;
    else grid[8][size - 15 + i] = on;
  });
  grid[size - 8][8] = true;

  let k = 0;
  let up = true;
  for (let right = size - 1; right > 0; right -= 2, up = !up) {
    if (right === 6) right--;
    for (let i = 0; i < size; i++) {
      const r = up ? size - 1 - i : i;
      for (const c of [right, right - 1]) {
        if (grid[r][c] !== undefined) continue;
        const bit = k < all.length * 8 && ((all[k >> 3] >> (7 - (k & 7))) & 1) === 1;
        k++;
        grid[r][c] = bit !== ((r + c) % 2 === 0);
      }
    }
  }
  let path = "";
  grid.forEach((row, r) => row.forEach((on, c) => (path += on ? `M${c} ${r}h1v1h-1z` : "")));
  return { size, path };
}
