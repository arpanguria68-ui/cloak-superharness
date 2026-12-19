// SPDX-License-Identifier: AGPL-3.0-only
import crypto from "node:crypto";
import net from "node:net";

/**
 * Global identifier catalogue: national IDs, tax IDs, health, device and online identifiers for the
 * regimes firms ask about (HIPAA, GDPR / UK GDPR, CCPA, PCI DSS, DPDP, LGPD, PIPEDA, APPI, PIPL,
 * PIPA, PDPA, POPIA, Australian Privacy Act, UAE PDPL).
 *
 * Each identifier has a detector (pattern + checksum validator, and for weak shapes a required
 * keyword just before the value), column header aliases, and a fake generator that keeps the format
 * and, where the real scheme has one, a valid check digit. Where a scheme reserves a range that is
 * never issued (NHS 999…, NINO "TN", SSN group 00…) the fake uses it, so a fake can never be a real
 * person's number. Adding an identifier is one entry here: the regex engine, the column classifier
 * and the fake generator all read this file.
 */

export type Regime =
  | "HIPAA" | "GDPR" | "UK_GDPR" | "CCPA" | "PCI_DSS" | "DPDP" | "LGPD" | "PIPEDA"
  | "APPI" | "PIPL" | "PIPA" | "PDPA_SG" | "POPIA" | "AU_PRIVACY" | "UAE_PDPL";

export type Handling = "replace" | "generalise" | "suppress" | "passthrough" | "in-place";

export interface IdentifierConcept {
  concept: string;
  label: string;
  /** ISO 3166 alpha-2, or "INTL" */
  country: string;
  regimes: Regime[];
  tier: 1 | 2 | 3 | 4;
  handling: Handling;
  coherenceGroup: string;
  description: string;
  /** column headers that mean this concept (keep them specific: short ones also match as substrings) */
  aliases: string[];
  /** template for a fake; retried until `valid` passes when one is given */
  fake?: (r: Rng, real: string) => string;
  valid?: (v: string) => boolean;
}

export interface IdentifierPattern {
  concept: string;
  regex: RegExp;
  confidence: number;
  validator?: (m: string) => boolean;
  /** required keyword in the ~48 characters before the match (for shapes that are not distinctive alone) */
  context?: RegExp;
  /** capture group holding the value; the regex then needs the `d` flag */
  group?: number;
  /** only active while one of these compliance profiles is on */
  profiles?: string[];
}

// ------------------------------------------------------------------ deterministic randomness

export interface Rng {
  int(n: number): number;
  digits(n: number): string;
  letters(n: number, alphabet?: string): string;
  pick<T>(xs: readonly T[]): T;
}

export function makeRng(seed: string): Rng {
  let pool = Buffer.alloc(0);
  let counter = 0;
  let pos = 0;
  const byte = () => {
    if (pos >= pool.length) {
      pool = crypto.createHash("sha256").update(`${seed}#${counter++}`).digest();
      pos = 0;
    }
    return pool[pos++];
  };
  const int = (n: number) => (((byte() << 24) | (byte() << 16) | (byte() << 8) | byte()) >>> 0) % n;
  return {
    int,
    digits: (n) => Array.from({ length: n }, () => String(int(10))).join(""),
    letters: (n, alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ") => Array.from({ length: n }, () => alphabet[int(alphabet.length)]).join(""),
    pick: (xs) => xs[int(xs.length)]
  };
}

/** Put the fake's letters and digits into the real value's layout (keeps its spaces, dashes, dots) */
export function applyLayout(real: string, fake: string): string {
  const realAlnum = real.replace(/[^A-Za-z0-9]/g, "");
  const fakeAlnum = fake.replace(/[^A-Za-z0-9]/g, "");
  if (realAlnum.length !== fakeAlnum.length) return fake;
  let i = 0;
  let out = "";
  for (const ch of real) out += /[A-Za-z0-9]/.test(ch) ? fakeAlnum[i++] : ch;
  return out;
}

/** Replace each digit / letter of the real value with a random one of the same class */
export function shapeLike(r: Rng, real: string, keep = 0): string {
  let seen = 0;
  let out = "";
  for (const ch of real) {
    const alnum = /[A-Za-z0-9]/.test(ch);
    if (alnum && seen++ < keep) out += ch;
    else if (/\d/.test(ch)) out += r.digits(1);
    else if (/[A-Z]/.test(ch)) out += r.letters(1);
    else if (/[a-z]/.test(ch)) out += r.letters(1).toLowerCase();
    else out += ch;
  }
  return out;
}

// ------------------------------------------------------------------ checksums

const D = (s: string) => s.replace(/\D/g, "");
const digitsOf = (s: string) => D(s).split("").map(Number);

export function luhnOk(s: string): boolean {
  const d = digitsOf(s);
  if (d.length < 2) return false;
  let sum = 0;
  for (let i = d.length - 1, alt = false; i >= 0; i--, alt = !alt) {
    let n = d[i];
    if (alt) n = n * 2 > 9 ? n * 2 - 9 : n * 2;
    sum += n;
  }
  return sum % 10 === 0;
}

const weighted = (d: number[], w: number[]) => w.reduce((s, x, i) => s + x * d[i], 0);

function validDate(yy: number, mm: number, dd: number): boolean {
  if (mm < 1 || mm > 12 || dd < 1) return false;
  return dd <= new Date(Date.UTC(2000 + (yy % 100), mm, 0)).getUTCDate() || (mm === 2 && dd === 29);
}

const nhsOk = (s: string) => {
  const d = digitsOf(s);
  if (d.length !== 10) return false;
  let c = 11 - (weighted(d, [10, 9, 8, 7, 6, 5, 4, 3, 2]) % 11);
  if (c === 11) c = 0;
  return c !== 10 && c === d[9];
};
const bsnOk = (s: string) => {
  const d = digitsOf(s);
  if (d.length !== 9) return false;
  const sum = weighted(d, [9, 8, 7, 6, 5, 4, 3, 2]) - d[8];
  return sum > 0 && sum % 11 === 0;
};
const peselOk = (s: string) => {
  const d = digitsOf(s);
  if (d.length !== 11) return false;
  const mm = (d[2] * 10 + d[3]) % 20;
  if (!validDate(d[0] * 10 + d[1], mm, d[4] * 10 + d[5])) return false;
  return (10 - (weighted(d, [1, 3, 7, 9, 1, 3, 7, 9, 1, 3]) % 10)) % 10 === d[10];
};
const cpfOk = (s: string) => {
  const d = digitsOf(s);
  if (d.length !== 11 || /^(\d)\1+$/.test(D(s))) return false;
  const c1 = ((weighted(d, [10, 9, 8, 7, 6, 5, 4, 3, 2]) * 10) % 11) % 10;
  const c2 = ((weighted(d, [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]) * 10) % 11) % 10;
  return c1 === d[9] && c2 === d[10];
};
const cnpjOk = (s: string) => {
  const d = digitsOf(s);
  if (d.length !== 14 || /^(\d)\1+$/.test(D(s))) return false;
  const dv = (w: number[]) => {
    const r = weighted(d, w) % 11;
    return r < 2 ? 0 : 11 - r;
  };
  return dv([5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]) === d[12] && dv([6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]) === d[13];
};
const steuerIdOk = (s: string) => {
  const d = digitsOf(s);
  if (d.length !== 11 || d[0] === 0) return false;
  let product = 10;
  for (let i = 0; i < 10; i++) {
    let sum = (d[i] + product) % 10;
    if (sum === 0) sum = 10;
    product = (sum * 2) % 11;
  }
  const check = 11 - product === 10 ? 0 : 11 - product;
  return check === d[10];
};
const nirOk = (s: string) => {
  const c = s.replace(/\s/g, "").toUpperCase();
  if (!/^[12]\d{4}(?:\d{2}|2A|2B)\d{8}$/.test(c)) return false;
  const body = c.slice(0, 13).replace("2A", "19").replace("2B", "18");
  return 97n - (BigInt(body) % 97n) === BigInt(c.slice(13));
};
const CF_ODD: Record<string, number> = { 0: 1, 1: 0, 2: 5, 3: 7, 4: 9, 5: 13, 6: 15, 7: 17, 8: 19, 9: 21, A: 1, B: 0, C: 5, D: 7, E: 9, F: 13, G: 15, H: 17, I: 19, J: 21, K: 2, L: 4, M: 18, N: 20, O: 11, P: 3, Q: 6, R: 8, S: 12, T: 14, U: 16, V: 10, W: 22, X: 25, Y: 24, Z: 23 };
const cfCheck = (c15: string) => {
  let sum = 0;
  for (let i = 0; i < 15; i++) {
    const ch = c15[i];
    sum += i % 2 === 0 ? CF_ODD[ch] : /\d/.test(ch) ? Number(ch) : ch.charCodeAt(0) - 65;
  }
  return String.fromCharCode(65 + (sum % 26));
};
const cfOk = (s: string) => /^[A-Z]{6}\d{2}[A-Z]\d{2}[A-Z]\d{3}[A-Z]$/.test(s) && cfCheck(s.slice(0, 15)) === s[15];
const DNI_LETTERS = "TRWAGMYFPDXBNJZSQVHLCKE";
const dniOk = (s: string) => {
  const c = s.replace(/[\s-]/g, "").toUpperCase();
  const m = c.match(/^([XYZ]?)(\d{7,8})([A-Z])$/);
  if (!m) return false;
  const num = Number((m[1] ? "XYZ".indexOf(m[1]) : "") + m[2]);
  return DNI_LETTERS[num % 23] === m[3];
};
const beNrnOk = (s: string) => {
  const d = D(s);
  if (d.length !== 11) return false;
  const n = Number(d.slice(0, 9));
  const c = Number(d.slice(9));
  return 97 - (n % 97) === c || 97 - ((2_000_000_000 + n) % 97) === c;
};
const sePnOk = (s: string) => {
  const d = D(s).slice(-10);
  return d.length === 10 && validDate(Number(d.slice(0, 2)), Number(d.slice(2, 4)), Number(d.slice(4, 6)) % 60) && luhnOk(d);
};
const HETU_CHARS = "0123456789ABCDEFHJKLMNPRSTUVWXY";
const hetuOk = (s: string) => {
  const c = s.toUpperCase();
  if (!validDate(Number(c.slice(4, 6)), Number(c.slice(2, 4)), Number(c.slice(0, 2)))) return false;
  return HETU_CHARS[Number(c.slice(0, 6) + c.slice(7, 10)) % 31] === c[10];
};
const ppsnOk = (s: string) => {
  const c = s.replace(/\s/g, "").toUpperCase();
  const m = c.match(/^(\d{7})([A-W])([ABWTXZ]?)$/);
  if (!m) return false;
  let sum = weighted(m[1].split("").map(Number), [8, 7, 6, 5, 4, 3, 2]);
  if (m[3]) sum += 9 * (m[3] === "W" ? 0 : m[3].charCodeAt(0) - 64);
  return "WABCDEFGHIJKLMNOPQRSTUV"[sum % 23] === m[2];
};
const ptNifOk = (s: string) => {
  const d = digitsOf(s);
  if (d.length !== 9) return false;
  const r = weighted(d, [9, 8, 7, 6, 5, 4, 3, 2]) % 11;
  return (r < 2 ? 0 : 11 - r) === d[8];
};
const tfnOk = (s: string) => {
  const d = digitsOf(s);
  if (d.length === 9) return weighted(d, [1, 4, 3, 7, 5, 8, 6, 9, 10]) % 11 === 0;
  if (d.length === 8) return weighted(d, [10, 7, 8, 4, 6, 3, 5, 1]) % 11 === 0;
  return false;
};
const auMedicareOk = (s: string) => {
  const d = digitsOf(s);
  return (d.length === 10 || d.length === 11) && d[0] >= 2 && d[0] <= 6 && weighted(d, [1, 3, 7, 9, 1, 3, 7, 9]) % 10 === d[8];
};
const abnOk = (s: string) => {
  const d = digitsOf(s);
  if (d.length !== 11) return false;
  d[0] -= 1;
  return weighted(d, [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19]) % 89 === 0;
};
const cnIdOk = (s: string) => {
  const c = s.toUpperCase();
  if (!/^\d{17}[\dX]$/.test(c) || !validDate(Number(c.slice(8, 10)), Number(c.slice(10, 12)), Number(c.slice(12, 14)))) return false;
  const sum = weighted(c.slice(0, 17).split("").map(Number), [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2]);
  return "10X98765432"[sum % 11] === c[17];
};
const myNumberOk = (s: string) => {
  const d = digitsOf(s);
  if (d.length !== 12) return false;
  let sum = 0;
  for (let n = 1; n <= 11; n++) sum += d[11 - n] * (n <= 6 ? n + 1 : n - 5);
  const r = sum % 11;
  return (r <= 1 ? 0 : 11 - r) === d[11];
};
const rrnOk = (s: string) => {
  const d = D(s);
  return d.length === 13 && validDate(Number(d.slice(0, 2)), Number(d.slice(2, 4)), Number(d.slice(4, 6)));
};
const nricOk = (s: string) => {
  const c = s.toUpperCase();
  if (!/^[STFGM]\d{7}[A-Z]$/.test(c)) return false;
  if (c[0] === "M") return true; // M-series check letters use a different table; format only
  let sum = weighted(c.slice(1, 8).split("").map(Number), [2, 7, 6, 5, 4, 3, 2]);
  if (c[0] === "T" || c[0] === "G") sum += 4;
  const table = c[0] === "S" || c[0] === "T" ? "JZIHGFEDCBA" : "XWUTRQPNMLK";
  return table[sum % 11] === c[8];
};
const zaIdOk = (s: string) => {
  const d = D(s);
  return d.length === 13 && validDate(Number(d.slice(0, 2)), Number(d.slice(2, 4)), Number(d.slice(4, 6))) && luhnOk(d);
};
const VIN_VAL: Record<string, number> = { A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8, J: 1, K: 2, L: 3, M: 4, N: 5, P: 7, R: 9, S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9 };
const vinCheck = (v: string) => {
  const w = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += (/\d/.test(v[i]) ? Number(v[i]) : VIN_VAL[v[i]] ?? 0) * w[i];
  const r = sum % 11;
  return r === 10 ? "X" : String(r);
};
const vinOk = (s: string) => /^[A-HJ-NPR-Z0-9]{17}$/.test(s) && /[A-Z]/.test(s) && /\d/.test(s) && vinCheck(s) === s[8];
const npiOk = (s: string) => D(s).length === 10 && luhnOk(`80840${D(s)}`);
const deaOk = (s: string) => {
  const d = digitsOf(s.slice(2));
  return d.length === 7 && (d[0] + d[2] + d[4] + 2 * (d[1] + d[3] + d[5])) % 10 === d[6];
};
const abaOk = (s: string) => {
  const d = digitsOf(s);
  return d.length === 9 && (3 * (d[0] + d[3] + d[6]) + 7 * (d[1] + d[4] + d[7]) + (d[2] + d[5] + d[8])) % 10 === 0;
};

// ------------------------------------------------------------------ catalogue

const EU: Regime[] = ["GDPR"];

const C = (c: Omit<IdentifierConcept, "coherenceGroup" | "tier" | "handling"> & Partial<Pick<IdentifierConcept, "coherenceGroup" | "tier" | "handling">>): IdentifierConcept => ({
  tier: 4,
  handling: "replace",
  coherenceGroup: "identity",
  ...c
});

export const IDENTIFIER_CONCEPTS: IdentifierConcept[] = [
  // United States
  C({ concept: "US_ITIN", label: "US Individual Taxpayer ID", country: "US", regimes: ["CCPA", "HIPAA"], description: "US ITIN (9XX-7X-XXXX)", aliases: ["itin", "individual taxpayer"], fake: (r) => `9${r.digits(2)}-93-${r.digits(4)}` }),
  C({ concept: "US_EIN", label: "US Employer ID", country: "US", regimes: ["CCPA"], tier: 3, coherenceGroup: "financial", description: "US Employer Identification Number", aliases: ["ein", "fein", "employer identification number", "federal tax id"], fake: (r) => `00-${r.digits(7)}` }),
  C({ concept: "US_MBI", label: "US Medicare Beneficiary ID", country: "US", regimes: ["HIPAA"], description: "US Medicare Beneficiary Identifier", aliases: ["mbi", "medicare beneficiary", "medicare id"], fake: (r) => { const L = "ACDEFGHJKMNPQRTUVWXY"; return `${1 + r.int(9)}${r.letters(1, L)}${r.letters(1, L)}${r.digits(1)}-${r.letters(1, L)}${r.letters(1, L)}${r.digits(1)}-${r.letters(2, L)}${r.digits(2)}`; } }),
  C({ concept: "US_NPI", label: "US National Provider ID", country: "US", regimes: ["HIPAA"], tier: 3, coherenceGroup: "none", description: "US National Provider Identifier (clinician / facility)", aliases: ["npi", "national provider identifier", "provider npi"], fake: (r) => `1${r.digits(9)}`, valid: npiOk }),
  C({ concept: "US_DEA", label: "US DEA registration", country: "US", regimes: ["HIPAA"], tier: 3, coherenceGroup: "none", description: "US DEA prescriber registration number", aliases: ["dea number", "dea registration", "dea no"], fake: (r) => `${r.letters(1, "ABFGMPRX")}${r.letters(1)}${r.digits(7)}`, valid: deaOk }),
  C({ concept: "US_ROUTING", label: "US bank routing number", country: "US", regimes: ["CCPA", "PCI_DSS"], tier: 3, coherenceGroup: "financial", description: "ABA routing transit number", aliases: ["routing number", "aba number", "routing transit", "rtn"], fake: (r) => `0${r.digits(8)}`, valid: abaOk }),
  // Health and other HIPAA identifiers that are not country specific
  // no header names it: given only when a column's values show it (each row's own long number or code)
  C({ concept: "RecordId", label: "Identifier found by its values", country: "INTL", regimes: ["GDPR", "UK_GDPR", "DPDP", "CCPA", "AU_PRIVACY", "PIPEDA"], description: "A value unique to each row (an account, reference or member number) under a header that doesn't say what it is", aliases: [], fake: (r, real) => shapeLike(r, real) }),
  C({ concept: "HealthPlanId", label: "Health plan / insurance member ID", country: "INTL", regimes: ["HIPAA", "GDPR", "UK_GDPR", "DPDP", "AU_PRIVACY", "PIPEDA"], description: "Health plan beneficiary, insurance member or policy number", aliases: ["member id", "member number", "policy number", "policy no", "subscriber id", "insurance id", "insurance number", "beneficiary id", "health plan id", "group number"], fake: (r, real) => shapeLike(r, real) }),
  C({ concept: "LicenseNumber", label: "Licence / certificate number", country: "INTL", regimes: ["HIPAA", "CCPA", "GDPR", "UK_GDPR", "DPDP"], description: "Driver's licence, professional licence or certificate number", aliases: ["driver license", "drivers license", "driving licence", "license number", "licence number", "dl number", "certificate number", "license no", "licence no"], fake: (r, real) => shapeLike(r, real) }),
  C({ concept: "VIN", label: "Vehicle identification number", country: "INTL", regimes: ["HIPAA", "CCPA", "GDPR", "UK_GDPR"], tier: 3, description: "17-character vehicle identification number", aliases: ["vin", "vin number", "vehicle identification number", "chassis number"], fake: (r) => { const A = "ABCDEFGHJKLMNPRSTUVWXYZ0123456789"; const base = r.letters(17, A); return base.slice(0, 8) + vinCheck(base) + base.slice(9); }, valid: vinOk }),
  C({ concept: "DeviceId", label: "Device identifier", country: "INTL", regimes: ["HIPAA", "GDPR", "UK_GDPR", "CCPA", "PIPL"], tier: 3, coherenceGroup: "none", description: "Device serial, IMEI, MAC address or advertising ID", aliases: ["imei", "mac address", "device id", "serial number", "device serial", "udid", "advertising id", "idfa", "gaid"], fake: (r, real) => /^[0-9A-Fa-f]{2}([:-])/.test(real) ? applyLayout(real, `02${"0".repeat(4)}${r.letters(6, "0123456789ABCDEF")}`) : /^\d{15}$/.test(real) ? (() => { for (;;) { const c = `35${r.digits(13)}`; if (luhnOk(c)) return c; } })() : shapeLike(r, real) }),
  C({ concept: "OnlineId", label: "Online identifier", country: "INTL", regimes: ["GDPR", "UK_GDPR", "CCPA", "PIPL"], tier: 3, coherenceGroup: "none", description: "Cookie, session, account or tracking identifier (UUIDs)", aliases: ["cookie id", "session id", "tracking id", "visitor id", "anonymous id", "user uuid", "client id"], fake: (r, real) => applyLayout(real, `${r.letters(8, "0123456789abcdef")}0000${r.letters(4, "0123456789abcdef")}8${r.letters(15, "0123456789abcdef")}`.slice(0, real.replace(/[^A-Za-z0-9]/g, "").length)) }),
  C({ concept: "CryptoWallet", label: "Crypto wallet address", country: "INTL", regimes: ["GDPR", "CCPA", "DPDP"], tier: 3, coherenceGroup: "financial", description: "Bitcoin / Ethereum wallet address", aliases: ["wallet address", "btc address", "eth address", "crypto address"], fake: (r, real) => real.startsWith("0x") ? `0x${r.letters(40, "0123456789abcdef")}` : `bc1q${r.letters(Math.max(26, real.length - 4), "023456789acdefghjklmnpqrstuvwxyz")}` }),
  C({ concept: "BIC", label: "SWIFT / BIC code", country: "INTL", regimes: ["GDPR", "PCI_DSS"], tier: 2, coherenceGroup: "financial", description: "Bank identifier code", aliases: ["swift code", "bic code", "swift bic", "bic swift"], fake: (r, real) => `SYNX${real.slice(4, 6) || "XX"}${r.letters(2)}${real.length > 8 ? r.letters(3) : ""}` }),
  C({ concept: "CardSecurityCode", label: "Card security code (CVV)", country: "INTL", regimes: ["PCI_DSS"], tier: 4, handling: "suppress", coherenceGroup: "financial", description: "Card verification value (never stored)", aliases: ["cvv", "cvc", "cvv2", "card security code", "security code"] }),
  C({ concept: "CardExpiry", label: "Card expiry", country: "INTL", regimes: ["PCI_DSS"], tier: 3, handling: "suppress", coherenceGroup: "financial", description: "Payment card expiry date", aliases: ["card expiry", "expiry date", "exp date", "expiration date", "valid thru"] }),
  C({ concept: "ClinicalDate", label: "Date related to a patient", country: "INTL", regimes: ["HIPAA"], tier: 3, handling: "generalise", coherenceGroup: "none", description: "Admission, discharge, service or death date (generalised to the year)", aliases: ["admission date", "admit date", "discharge date", "date of service", "service date", "date of death", "death date", "visit date", "encounter date", "procedure date"] }),
  C({ concept: "AgeOver89", label: "Age over 89", country: "INTL", regimes: ["HIPAA"], tier: 3, handling: "generalise", coherenceGroup: "none", description: "Ages above 89 (reported as 90+)", aliases: [] }),
  C({ concept: "SpecialCategory", label: "Special category data", country: "INTL", regimes: ["GDPR", "UK_GDPR", "LGPD", "POPIA", "PIPL", "DPDP"], tier: 4, handling: "suppress", coherenceGroup: "none", description: "Religion, ethnicity, political opinion, union membership, sexual orientation, genetic or biometric data", aliases: ["religion", "religious belief", "ethnicity", "ethnic origin", "race", "political opinion", "political affiliation", "party membership", "trade union", "union membership", "sexual orientation", "genetic data", "biometric", "fingerprint", "face template", "caste"] }),
  C({ concept: "NationalId", label: "National ID (any country)", country: "INTL", regimes: ["GDPR", "UK_GDPR", "CCPA", "DPDP", "LGPD", "PIPEDA", "APPI", "PIPL", "PIPA", "PDPA_SG", "POPIA", "AU_PRIVACY", "UAE_PDPL", "HIPAA"], description: "Government or tax identity number of a person, any country (mixed columns included)", aliases: ["national id", "national id number", "national identity number", "national identification number", "government id", "government id number", "id number", "identity card number", "id card number", "personal id", "personal identity number", "citizen id", "tax id", "tax number", "tax identification number", "tin", "taxpayer id"], fake: (r, real) => shapeLike(r, real) }),
  // United Kingdom
  C({ concept: "UK_NINO", label: "UK National Insurance number", country: "GB", regimes: ["UK_GDPR"], description: "UK National Insurance number", aliases: ["nino", "national insurance", "ni number", "national insurance number"], fake: (r, real) => applyLayout(real, `TN${r.digits(6)}${r.letters(1, "ABCD")}`) }),
  C({ concept: "UK_NHS", label: "UK NHS number", country: "GB", regimes: ["UK_GDPR", "HIPAA"], description: "UK NHS number", aliases: ["nhs number", "nhs no", "nhs id", "chi number"], fake: (r, real) => applyLayout(real, `999${r.digits(7)}`), valid: nhsOk }),
  // European Union
  C({ concept: "DE_TAX_ID", label: "German tax ID (Steuer-ID)", country: "DE", regimes: EU, description: "German Steueridentifikationsnummer", aliases: ["steuer id", "steuerid", "steueridentifikationsnummer", "idnr", "german tax id"], fake: (r, real) => applyLayout(real, `${1 + r.int(9)}${r.digits(10)}`), valid: steuerIdOk }),
  C({ concept: "FR_NIR", label: "French social security number (NIR)", country: "FR", regimes: EU, description: "French INSEE / NIR number", aliases: ["nir", "insee", "numero de securite sociale", "securite sociale"], fake: (r, real) => { const body = `${1 + r.int(2)}${r.digits(2)}${String(1 + r.int(12)).padStart(2, "0")}99${r.digits(6)}`; return applyLayout(real, body + String(97n - (BigInt(body) % 97n)).padStart(2, "0")); } }),
  C({ concept: "IT_CODICE_FISCALE", label: "Italian Codice Fiscale", country: "IT", regimes: EU, description: "Italian tax code", aliases: ["codice fiscale", "codicefiscale", "cod fiscale"], fake: (r) => { const b = `${r.letters(6)}${r.digits(2)}${r.letters(1, "ABCDEHLMPRST")}${String(1 + r.int(28)).padStart(2, "0")}Z${r.digits(3)}`; return b + cfCheck(b); } }),
  C({ concept: "ES_DNI", label: "Spanish DNI / NIE", country: "ES", regimes: EU, description: "Spanish national identity or foreigner number", aliases: ["dni", "nie", "documento nacional", "numero de identidad"], fake: (r, real) => { const nie = /^[XYZ]/i.test(real); const p = nie ? r.letters(1, "XYZ") : ""; const n = r.digits(nie ? 7 : 8); const num = Number((p ? "XYZ".indexOf(p) : "") + n); return applyLayout(real, `${p}${n}${DNI_LETTERS[num % 23]}`); }, valid: dniOk }),
  C({ concept: "NL_BSN", label: "Dutch BSN", country: "NL", regimes: EU, description: "Dutch burgerservicenummer", aliases: ["bsn", "burgerservicenummer", "sofinummer"], fake: (r, real) => applyLayout(real, r.digits(9)), valid: bsnOk }),
  C({ concept: "PL_PESEL", label: "Polish PESEL", country: "PL", regimes: EU, description: "Polish national identification number", aliases: ["pesel"], fake: (r) => `${r.digits(2)}${String(1 + r.int(12)).padStart(2, "0")}${String(1 + r.int(28)).padStart(2, "0")}${r.digits(5)}`, valid: peselOk }),
  C({ concept: "BE_NRN", label: "Belgian national number", country: "BE", regimes: EU, description: "Belgian rijksregisternummer", aliases: ["rijksregisternummer", "numero national", "national register number", "insz"], fake: (r, real) => { const b = `${r.digits(2)}${String(1 + r.int(12)).padStart(2, "0")}${String(1 + r.int(28)).padStart(2, "0")}${r.digits(3)}`; return applyLayout(real, b + String(97 - (Number(b) % 97)).padStart(2, "0")); } }),
  C({ concept: "SE_PERSONNUMMER", label: "Swedish personnummer", country: "SE", regimes: EU, description: "Swedish personal identity number", aliases: ["personnummer", "personal identity number"], fake: (r, real) => { const body = `${r.digits(2)}${String(1 + r.int(12)).padStart(2, "0")}${String(1 + r.int(28)).padStart(2, "0")}${r.digits(4)}`; return applyLayout(real, real.replace(/\D/g, "").length === 12 ? `19${body}` : body); }, valid: sePnOk }),
  C({ concept: "DK_CPR", label: "Danish CPR number", country: "DK", regimes: EU, description: "Danish personal registration number", aliases: ["cpr number", "cpr nr", "personnummer dk"], fake: (r, real) => applyLayout(real, `${String(1 + r.int(28)).padStart(2, "0")}${String(1 + r.int(12)).padStart(2, "0")}${r.digits(6)}`) }),
  C({ concept: "FI_HETU", label: "Finnish personal identity code", country: "FI", regimes: EU, description: "Finnish henkilötunnus", aliases: ["hetu", "henkilotunnus", "personal identity code"], fake: (r) => { const b = `${String(1 + r.int(28)).padStart(2, "0")}${String(1 + r.int(12)).padStart(2, "0")}${r.digits(2)}`; const n = `9${r.digits(2)}`; return `${b}-${n}${HETU_CHARS[Number(b + n) % 31]}`; } }),
  C({ concept: "IE_PPSN", label: "Irish PPS number", country: "IE", regimes: EU, description: "Irish Personal Public Service number", aliases: ["ppsn", "pps number", "personal public service"], fake: (r) => `${r.digits(7)}${r.letters(1, "ABCDEFGHIJKLMNOPQRSTUVW")}`, valid: ppsnOk }),
  C({ concept: "PT_NIF", label: "Portuguese NIF", country: "PT", regimes: EU, description: "Portuguese taxpayer number", aliases: ["nif number", "numero de contribuinte", "contribuinte"], fake: (r) => `${1 + r.int(3)}${r.digits(8)}`, valid: ptNifOk }),
  C({ concept: "EU_VAT", label: "EU / UK VAT number", country: "INTL", regimes: ["GDPR", "UK_GDPR"], tier: 3, coherenceGroup: "financial", description: "Value added tax registration number (identifies sole traders)", aliases: ["vat number", "vat id", "vat no", "vat registration", "ust idnr", "tva intracommunautaire"], fake: (r, real) => `${real.slice(0, 2).toUpperCase()}${shapeLike(r, real.slice(2))}` }),
  // Americas
  C({ concept: "CA_SIN", label: "Canadian Social Insurance Number", country: "CA", regimes: ["PIPEDA"], description: "Canadian SIN", aliases: ["social insurance number", "sin number", "numero d assurance sociale"], fake: (r, real) => applyLayout(real, `0${r.digits(8)}`), valid: luhnOk }),
  C({ concept: "BR_CPF", label: "Brazilian CPF", country: "BR", regimes: ["LGPD"], description: "Brazilian individual taxpayer number", aliases: ["cpf", "cadastro de pessoas fisicas"], fake: (r, real) => applyLayout(real, r.digits(11)), valid: cpfOk }),
  C({ concept: "BR_CNPJ", label: "Brazilian CNPJ", country: "BR", regimes: ["LGPD"], tier: 3, coherenceGroup: "financial", description: "Brazilian company taxpayer number", aliases: ["cnpj"], fake: (r, real) => {
    const d = `${r.digits(8)}0001`.split("").map(Number);
    const dv = (w: number[]) => { const x = weighted(d, w) % 11; return x < 2 ? 0 : 11 - x; };
    d.push(dv([5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]));
    d.push(dv([6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]));
    return applyLayout(real, d.join(""));
  }, valid: cnpjOk }),
  C({ concept: "MX_CURP", label: "Mexican CURP", country: "MX", regimes: ["LGPD", "CCPA"], description: "Mexican population registry key", aliases: ["curp"], fake: (r) => `${r.letters(1)}${r.letters(1, "AEIOU")}${r.letters(2)}${r.digits(2)}${String(1 + r.int(12)).padStart(2, "0")}${String(1 + r.int(28)).padStart(2, "0")}${r.letters(1, "HM")}NE${r.letters(3, "BCDFGHJKLMNPQRSTVWXYZ")}0${r.digits(1)}` }),
  C({ concept: "MX_RFC", label: "Mexican RFC", country: "MX", regimes: ["CCPA"], description: "Mexican taxpayer registry", aliases: ["rfc", "registro federal de contribuyentes"], fake: (r, real) => shapeLike(r, real) }),
  // Asia-Pacific, Africa, Middle East
  C({ concept: "AU_TFN", label: "Australian Tax File Number", country: "AU", regimes: ["AU_PRIVACY"], description: "Australian TFN", aliases: ["tfn", "tax file number"], fake: (r, real) => applyLayout(real, r.digits(D(real).length === 8 ? 8 : 9)), valid: tfnOk }),
  C({ concept: "AU_MEDICARE", label: "Australian Medicare number", country: "AU", regimes: ["AU_PRIVACY", "HIPAA"], description: "Australian Medicare card number", aliases: ["medicare number", "medicare card", "medicare no"], fake: (r, real) => applyLayout(real, `${2 + r.int(5)}${r.digits(D(real).length === 11 ? 10 : 9)}`), valid: auMedicareOk }),
  C({ concept: "AU_ABN", label: "Australian Business Number", country: "AU", regimes: ["AU_PRIVACY"], tier: 3, coherenceGroup: "financial", description: "Australian ABN", aliases: ["abn number", "australian business number"], fake: (r, real) => applyLayout(real, `${1 + r.int(9)}${r.digits(10)}`), valid: abnOk }),
  C({ concept: "CN_RESIDENT_ID", label: "Chinese resident ID", country: "CN", regimes: ["PIPL"], description: "PRC resident identity card number", aliases: ["resident id", "shenfenzheng", "身份证", "身份证号"], fake: (r) => { const b = `${1 + r.int(9)}${r.digits(5)}19${r.digits(2)}${String(1 + r.int(12)).padStart(2, "0")}${String(1 + r.int(28)).padStart(2, "0")}${r.digits(3)}`; const sum = weighted(b.split("").map(Number), [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2]); return b + "10X98765432"[sum % 11]; } }),
  C({ concept: "JP_MY_NUMBER", label: "Japanese My Number", country: "JP", regimes: ["APPI"], description: "Japanese individual number", aliases: ["my number", "mynumber", "individual number", "マイナンバー", "個人番号"], fake: (r, real) => applyLayout(real, r.digits(12)), valid: myNumberOk }),
  C({ concept: "KR_RRN", label: "Korean resident registration number", country: "KR", regimes: ["PIPA"], description: "South Korean RRN", aliases: ["rrn", "resident registration number", "주민등록번호"], fake: (r, real) => applyLayout(real, `${r.digits(2)}${String(1 + r.int(12)).padStart(2, "0")}${String(1 + r.int(28)).padStart(2, "0")}${1 + r.int(4)}${r.digits(6)}`) }),
  C({ concept: "SG_NRIC", label: "Singapore NRIC / FIN", country: "SG", regimes: ["PDPA_SG"], description: "Singapore identity card or foreign identification number", aliases: ["nric", "fin number", "nric fin"], fake: (r) => { const p = r.letters(1, "ST"); const d = r.digits(7); const sum = weighted(d.split("").map(Number), [2, 7, 6, 5, 4, 3, 2]) + (p === "T" ? 4 : 0); return `${p}${d}${"JZIHGFEDCBA"[sum % 11]}`; } }),
  C({ concept: "ZA_ID", label: "South African ID number", country: "ZA", regimes: ["POPIA"], description: "South African identity number", aliases: ["sa id", "rsa id", "south african id", "identity number"], fake: (r) => `${r.digits(2)}${String(1 + r.int(12)).padStart(2, "0")}${String(1 + r.int(28)).padStart(2, "0")}${r.digits(4)}08${r.digits(1)}`, valid: zaIdOk }),
  C({ concept: "AE_EMIRATES_ID", label: "UAE Emirates ID", country: "AE", regimes: ["UAE_PDPL"], description: "UAE Emirates ID number", aliases: ["emirates id", "eid number", "uae id"], fake: (r, real) => applyLayout(real, `784${r.digits(12)}`), valid: luhnOk }),
  // India (in addition to PAN, Aadhaar, GSTIN, IFSC, UPI already in the base ontology)
  C({ concept: "IN_VOTER_ID", label: "Indian voter ID (EPIC)", country: "IN", regimes: ["DPDP"], description: "Election commission photo identity card number", aliases: ["voter id", "epic number", "epic no", "election card"], fake: (r) => `${r.letters(3)}${r.digits(7)}` }),
  C({ concept: "IN_ABHA", label: "Indian ABHA number", country: "IN", regimes: ["DPDP", "HIPAA"], description: "Ayushman Bharat health account number", aliases: ["abha number", "abha no", "health account number"], fake: (r) => `91-${r.digits(4)}-${r.digits(4)}-${r.digits(4)}` }),
  C({ concept: "IN_DRIVING_LICENCE", label: "Indian driving licence", country: "IN", regimes: ["DPDP"], description: "Indian driving licence number", aliases: ["dl no", "driving licence no", "driving license no"], fake: (r, real) => applyLayout(real, `${r.letters(2)}${r.digits(2)}20${r.digits(9)}`) })
];

/** Extra header aliases for concepts that already exist in the base ontology */
export const EXTRA_ALIASES: Record<string, string[]> = {
  // single-word headers that name the person a row is about (exact match only; see context.ts)
  PersonName: ["patient", "patient name", "client", "policyholder", "policy holder", "insured", "insured name", "account holder", "borrower", "guarantor", "nominee", "payee", "recipient", "tenant", "student", "pupil", "pupil name", "learner", "trainee", "attendee", "student name", "candidate", "passenger", "guest name", "given name", "surname", "forename", "middle name", "maiden name", "family name", "father name", "mother name", "spouse name", "guardian name", "guardian", "contact person", "next of kin", "emergency contact", "supervisor"],
  EmployeeId: ["uan", "uan no", "pf no", "esi no"],
  Phone: ["fax", "fax number", "home phone", "work phone", "telefon", "telefono", "telephone number"],
  Postcode: ["postleitzahl", "plz", "code postal", "cap", "cep", "eircode"],
  SSN: ["social security no", "ssn number"],
  Passport: ["passport id", "reisepass", "passeport", "pasaporte"],
  HealthId: ["medical record number", "medical record no", "chart number", "patient number", "hospital number", "mrn number"],
  DateOfBirth: ["birth date", "birthdate", "born", "birthday", "birth dt", "geburtsdatum", "date de naissance", "fecha de nacimiento"],
  StreetAddress: ["strasse", "adresse", "direccion", "indirizzo", "endereco"],
  City: ["location", "place of birth", "birthplace", "hometown", "home town"],
  Diagnosis: ["illness", "ailment", "disease", "medical condition", "health condition", "medical history", "symptoms", "allergies", "medication", "prescription"],
  IpAddress: ["ipv6", "ip addr", "source ip", "x forwarded for"]
};

// ------------------------------------------------------------------ detectors

const DATE_RX = String.raw`(?:\d{4}-\d{2}-\d{2}|\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{4}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4})`;
const NUMERIC_ID = String.raw`(?=[A-Z0-9-]*\d)[A-Z0-9][A-Z0-9-]{3,18}[A-Z0-9]`;
const kw = (words: string) => new RegExp(String.raw`\b(?:${words})\W{0,6}(?:(?:no|nr|num|number|id|#)\W{0,3})?$`, "i");

export const IDENTIFIER_PATTERNS: IdentifierPattern[] = [
  // US
  { concept: "SSN", regex: /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g, confidence: 0.93 },
  { concept: "SSN", regex: /\b(?!000|666|9\d\d)\d{3}\s?(?!00)\d{2}\s?(?!0000)\d{4}\b/g, confidence: 0.97, context: kw("ssn|social security") },
  { concept: "US_ITIN", regex: /\b9\d{2}-(?:5\d|6[0-5]|7\d|8[0-8]|9[0-24-9])-\d{4}\b/g, confidence: 0.94 },
  { concept: "US_EIN", regex: /\b\d{2}-?\d{7}\b/g, confidence: 0.96, context: kw("ein|fein|employer id(?:entification)?|federal tax id|tax id") },
  { concept: "US_MBI", regex: /\b[1-9][AC-HJKMNP-RT-Y][AC-HJKMNP-RT-Y0-9]\d-?[AC-HJKMNP-RT-Y][AC-HJKMNP-RT-Y0-9]\d-?[AC-HJKMNP-RT-Y]{2}\d{2}\b/g, confidence: 0.95 },
  { concept: "US_NPI", regex: /\b\d{10}\b/g, confidence: 0.96, validator: npiOk, context: kw("npi|provider") },
  { concept: "US_DEA", regex: /\b[ABFGMPRX][A-Z9]\d{7}\b/g, confidence: 0.93, validator: deaOk },
  { concept: "US_ROUTING", regex: /\b\d{9}\b/g, confidence: 0.96, validator: abaOk, context: kw("routing|aba|rtn|transit") },
  { concept: "Phone", regex: /(?:\+1[\s.-]?)?(?:\(\d{3}\)\s?|\b\d{3}[.-])\d{3}[.-]\d{4}\b/g, confidence: 0.9 },
  { concept: "Phone", regex: /\+(?!91)[1-9]\d{0,2}(?:[\s.-]?\(?\d{1,5}\)?){2,6}(?!\d)/g, confidence: 0.9, validator: (m) => { const n = D(m).length; return n >= 8 && n <= 15; } },
  { concept: "Phone", regex: /(?<![\w+])\+?\d[\d\s().-]{6,18}\d\b/g, confidence: 0.95, context: kw("fax|tel|phone|mobile|cell"), validator: (m) => { const n = D(m).length; return n >= 7 && n <= 15; } },
  { concept: "Postcode", regex: /\b\d{5}-\d{4}\b/g, confidence: 0.82 },
  { concept: "Postcode", regex: /\b\d{5}\b/g, confidence: 0.8, context: /(?:\b[Zz][Ii][Pp](?:\s*[Cc]ode)?\W{0,4}|[A-Za-z.],\s*(?:A[LKZR]|C[AOT]|D[CE]|FL|GA|HI|I[ADLN]|K[SY]|LA|M[ADEINOST]|N[CDEHJMVY]|O[HKR]|PA|RI|S[CD]|T[NX]|UT|V[AT]|W[AIVY])\s+)$/ },
  // HIPAA identifiers that need a keyword
  { concept: "HealthId", regex: new RegExp(`\\b${NUMERIC_ID}\\b`, "gi"), confidence: 0.96, context: kw("mrn|medical record|patient|chart|hospital|uhid") },
  { concept: "HealthPlanId", regex: new RegExp(`\\b${NUMERIC_ID}\\b`, "gi"), confidence: 0.95, context: kw("member|policy|subscriber|insurance|beneficiary|health plan|group") },
  { concept: "BankAccount", regex: /\b\d[\d -]{4,22}\d\b/g, confidence: 0.95, context: kw("account|acct|ac(?=\\W{0,3}(?:no|number|num)\\b)") },
  // "A/c" with the code before it run on, as OCR reads it: "HDFC0001234A/c 50100234567812"
  { concept: "BankAccount", regex: /\b\d[\d -]{4,22}\d\b/g, confidence: 0.95, context: /(?<![A-Za-z])a\/c\W{0,6}(?:(?:no|nr|num|number|id|#)\W{0,3})?$/i },
  // a payment address at any bank, when the text says that is what it is
  { concept: "UPI", regex: /\b[A-Za-z0-9][A-Za-z0-9._-]{1,60}@[A-Za-z][A-Za-z0-9]{1,30}\b(?!\.[A-Za-z])/g, confidence: 0.95, context: kw("upi|vpa|bhim|gpay|phonepe") },
  { concept: "LicenseNumber", regex: new RegExp(`\\b${NUMERIC_ID}\\b`, "gi"), confidence: 0.94, context: kw("driver'?s?\\s*licen[cs]e|driving\\s*licen[cs]e|licen[cs]e|dl|certificate") },
  { concept: "Passport", regex: /\b(?=[A-Z0-9]*\d)[A-Z0-9]{6,9}\b/g, confidence: 0.95, context: kw("passport|passeport|reisepass|pasaporte") },
  { concept: "VIN", regex: /\b[A-HJ-NPR-Z0-9]{17}\b/g, confidence: 0.94, validator: vinOk },
  { concept: "VIN", regex: /\b[A-HJ-NPR-Z0-9]{17}\b/g, confidence: 0.96, context: kw("vin|chassis|vehicle") },
  { concept: "DeviceId", regex: /\b\d{15}\b/g, confidence: 0.97, validator: luhnOk, context: kw("imei|device") },
  { concept: "DeviceId", regex: /\b(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}\b/g, confidence: 0.93 },
  { concept: "DeviceId", regex: new RegExp(`\\b${NUMERIC_ID}\\b`, "gi"), confidence: 0.93, context: kw("serial|device|udid|idfa|gaid") },
  { concept: "IpAddress", regex: /(?<![\w:])(?:[0-9A-Fa-f]{1,4}:){2,7}[0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{1,4}){0,6}(?![\w:])|(?<![\w:])::(?:[0-9A-Fa-f]{1,4}:){0,6}[0-9A-Fa-f]{1,4}(?![\w:])/g, confidence: 0.92, validator: (m) => net.isIPv6(m) && m.includes(":") && /[0-9a-f]/i.test(m) && !/^\d{1,2}:\d{2}(?::\d{2})?$/.test(m) },
  { concept: "CryptoWallet", regex: /\b0x[a-fA-F0-9]{40}\b/g, confidence: 0.95 },
  { concept: "CryptoWallet", regex: /\bbc1[ac-hj-np-z02-9]{25,59}\b/g, confidence: 0.95 },
  { concept: "BIC", regex: /\b[A-Z]{6}[A-Z2-9][A-NP-Z0-9](?:[A-Z0-9]{3})?\b/g, confidence: 0.94, context: kw("swift|bic") },
  { concept: "CardSecurityCode", regex: /\b\d{3,4}\b/g, confidence: 0.97, context: kw("cvv2?|cvc2?|security code|card code") },
  { concept: "CardExpiry", regex: /\b(?:0[1-9]|1[0-2])\s?\/\s?(?:\d{2}|20\d{2})\b/g, confidence: 0.95, context: /(?:exp(?:iry|iration|ires)?|valid\s*(?:thru|through|until))\W{0,8}(?:date\W{0,3})?$/i },
  { concept: "DateOfBirth", regex: new RegExp(DATE_RX, "gi"), confidence: 0.97, context: /(?:\bdob|d\.o\.b\.?|date of birth|birth\s*date|born(?:\s+on)?|geb\.?|geboren)\W{0,6}$/i },
  { concept: "ClinicalDate", regex: new RegExp(DATE_RX, "gi"), confidence: 0.96, context: /(?:admi(?:tted|ssion|t)(?:\s*date)?(?:\s+on)?|discharged?(?:\s*date)?(?:\s+on)?|date of (?:service|death|visit)|\bdos|deceased(?:\s+on)?|died(?:\s+on)?|expired(?:\s+on)?|seen(?:\s+on)?|visit(?:ed)?(?:\s+on)?)\W{0,6}$/i },
  // HIPAA Safe Harbor profile: every full date in free text is generalised to the year
  { concept: "ClinicalDate", regex: new RegExp(DATE_RX, "gi"), confidence: 0.6, profiles: ["HIPAA"] },
  { concept: "AgeOver89", regex: /\b((?:9\d|1[0-2]\d))(?=[\s-]*(?:years?|yrs?|y\/?o)\b)/dgi, group: 1, confidence: 0.95 },
  { concept: "AgeOver89", regex: /\bage[d:]?\s*((?:9\d|1[0-2]\d))\b/dgi, group: 1, confidence: 0.95 },
  // GDPR profile: UUIDs are online identifiers (off by default: most UUIDs are record keys)
  { concept: "OnlineId", regex: /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g, confidence: 0.9, profiles: ["GDPR", "UK_GDPR", "CCPA"] },
  { concept: "OnlineId", regex: /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g, confidence: 0.95, context: kw("cookie|session|visitor|tracking|device|anonymous|client") },
  // UK
  { concept: "UK_NINO", regex: /\b(?!BG|GB|NK|KN|TN|NT|ZZ)[A-CEGHJ-PR-TW-Z][A-CEGHJ-NPR-TW-Z]\s?\d{2}\s?\d{2}\s?\d{2}\s?[A-D]\b/g, confidence: 0.95 },
  { concept: "UK_NHS", regex: /\b\d{3}[\s-]?\d{3}[\s-]?\d{4}\b/g, confidence: 0.97, validator: nhsOk, context: kw("nhs|chi") },
  { concept: "Postcode", regex: /\b(?:[A-PR-UWYZ][A-HK-Y]?\d[A-Z\d]?|GIR)\s?\d[ABD-HJLNP-UW-Z]{2}\b/g, confidence: 0.85 },
  // EU
  { concept: "DE_TAX_ID", regex: /\b\d{2}\s?\d{3}\s?\d{3}\s?\d{3}\b/g, confidence: 0.96, validator: steuerIdOk, context: kw("steuer[- ]?id|steueridentifikationsnummer|idnr|tax id|tin") },
  { concept: "FR_NIR", regex: /\b[12]\s?\d{2}\s?\d{2}\s?(?:\d{2}|2A|2B)\s?\d{3}\s?\d{3}\s?\d{2}\b/gi, confidence: 0.97, validator: nirOk },
  { concept: "IT_CODICE_FISCALE", regex: /\b[A-Z]{6}\d{2}[A-EHLMPR-T]\d{2}[A-Z]\d{3}[A-Z]\b/g, confidence: 0.97, validator: cfOk },
  { concept: "ES_DNI", regex: /\b\d{8}-?[A-HJ-NP-TV-Z]\b/g, confidence: 0.92, validator: dniOk },
  { concept: "ES_DNI", regex: /\b[XYZ]-?\d{7}-?[A-HJ-NP-TV-Z]\b/g, confidence: 0.94, validator: dniOk },
  { concept: "NL_BSN", regex: /\b\d{4}\.?\d{2}\.?\d{3}\b/g, confidence: 0.96, validator: bsnOk, context: kw("bsn|burgerservicenummer|sofi") },
  { concept: "PL_PESEL", regex: /\b\d{11}\b/g, confidence: 0.96, validator: peselOk, context: kw("pesel") },
  { concept: "BE_NRN", regex: /\b\d{2}\.\d{2}\.\d{2}-\d{3}\.\d{2}\b/g, confidence: 0.94, validator: beNrnOk },
  { concept: "BE_NRN", regex: /\b\d{11}\b/g, confidence: 0.96, validator: beNrnOk, context: kw("rijksregister|national register|numero national|insz|nrn") },
  { concept: "SE_PERSONNUMMER", regex: /\b(?:19|20)?\d{6}[-+]\d{4}\b/g, confidence: 0.9, validator: sePnOk },
  { concept: "DK_CPR", regex: /\b(?:0[1-9]|[12]\d|3[01])(?:0[1-9]|1[0-2])\d{2}-?\d{4}\b/g, confidence: 0.95, context: kw("cpr") },
  { concept: "FI_HETU", regex: /\b(?:0[1-9]|[12]\d|3[01])(?:0[1-9]|1[0-2])\d{2}[-+A-FU-Y]\d{3}[0-9A-FHJ-NPR-Y]\b/g, confidence: 0.95, validator: hetuOk },
  { concept: "IE_PPSN", regex: /\b\d{7}[A-W][ABWTXZ]?\b/g, confidence: 0.93, validator: ppsnOk },
  { concept: "PT_NIF", regex: /\b\d{9}\b/g, confidence: 0.96, validator: ptNifOk, context: kw("nif|contribuinte") },
  { concept: "EU_VAT", regex: /\b(?:ATU\d{8}|BE[01]\d{9}|BG\d{9,10}|CY\d{8}[A-Z]|CZ\d{8,10}|DE\d{9}|DK\d{8}|EE\d{9}|EL\d{9}|ES[A-Z0-9]\d{7}[A-Z0-9]|FI\d{8}|FR[A-HJ-NP-Z0-9]{2}\d{9}|HR\d{11}|HU\d{8}|IE\d{7}[A-W][A-I]?|IT\d{11}|LT(?:\d{9}|\d{12})|LU\d{8}|LV\d{11}|MT\d{8}|NL\d{9}B\d{2}|PL\d{10}|PT\d{9}|RO\d{2,10}|SE\d{12}|SI\d{8}|SK\d{10}|GB\d{9}(?:\d{3})?)\b/g, confidence: 0.86 },
  // Americas
  { concept: "CA_SIN", regex: /\b\d{3}[\s-]\d{3}[\s-]\d{3}\b/g, confidence: 0.85, validator: luhnOk },
  { concept: "CA_SIN", regex: /\b\d{3}[\s-]?\d{3}[\s-]?\d{3}\b/g, confidence: 0.97, validator: luhnOk, context: kw("sin|social insurance") },
  { concept: "Postcode", regex: /\b[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z]\s?\d[ABCEGHJ-NPRSTV-Z]\d\b/g, confidence: 0.85 },
  { concept: "BR_CPF", regex: /\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, confidence: 0.97, validator: cpfOk },
  { concept: "BR_CPF", regex: /\b\d{11}\b/g, confidence: 0.97, validator: cpfOk, context: kw("cpf") },
  { concept: "BR_CNPJ", regex: /\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g, confidence: 0.97, validator: cnpjOk },
  { concept: "MX_CURP", regex: /\b[A-Z][AEIOUX][A-Z]{2}\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])[HMX](?:AS|B[CS]|C[CLMSH]|D[FG]|G[TR]|HG|JC|M[CNS]|N[ETL]|OC|PL|Q[TR]|S[PLR]|T[CSL]|VZ|YN|ZS|NE)[B-DF-HJ-NP-TV-Z]{3}[A-Z\d]\d\b/g, confidence: 0.97 },
  { concept: "MX_RFC", regex: /\b[A-ZÑ&]{3,4}\d{6}[A-Z\d]{3}\b/g, confidence: 0.95, context: kw("rfc") },
  // Asia-Pacific, Africa, Middle East
  { concept: "AU_TFN", regex: /\b\d{3}\s?\d{3}\s?\d{2,3}\b/g, confidence: 0.96, validator: tfnOk, context: kw("tfn|tax file") },
  { concept: "AU_MEDICARE", regex: /\b[2-6]\d{3}\s?\d{5}\s?\d(?:[\s-]?\d)?\b/g, confidence: 0.96, validator: auMedicareOk, context: kw("medicare") },
  { concept: "AU_ABN", regex: /\b\d{2}\s?\d{3}\s?\d{3}\s?\d{3}\b/g, confidence: 0.96, validator: abnOk, context: kw("abn|australian business") },
  { concept: "CN_RESIDENT_ID", regex: /\b[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]\b/g, confidence: 0.96, validator: cnIdOk },
  { concept: "JP_MY_NUMBER", regex: /\b\d{4}\s?\d{4}\s?\d{4}\b/g, confidence: 0.97, validator: myNumberOk, context: /(?:my\s*number|individual number|マイナンバー|個人番号)\W{0,6}(?:(?:no|number|#)\W{0,3})?$/i },
  { concept: "KR_RRN", regex: /\b\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])-[1-8]\d{6}\b/g, confidence: 0.94, validator: rrnOk },
  { concept: "KR_RRN", regex: /\b\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])-?[1-8]\d{6}\b/g, confidence: 0.97, validator: rrnOk, context: /(?:rrn|resident registration|주민등록번호?)\W{0,6}(?:(?:no|number|#)\W{0,3})?$/i },
  { concept: "SG_NRIC", regex: /\b[STFGM]\d{7}[A-Z]\b/g, confidence: 0.96, validator: nricOk },
  { concept: "ZA_ID", regex: /\b\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{4}[01]\d{2}\b/g, confidence: 0.96, validator: zaIdOk },
  { concept: "AE_EMIRATES_ID", regex: /\b784-?\d{4}-?\d{7}-?\d\b/g, confidence: 0.97, validator: luhnOk },
  // India
  { concept: "IN_VOTER_ID", regex: /\b[A-Z]{3}\d{7}\b/g, confidence: 0.95, context: kw("voter|epic|election") },
  { concept: "IN_ABHA", regex: /\b\d{2}-\d{4}-\d{4}-\d{4}\b/g, confidence: 0.92 },
  { concept: "IN_DRIVING_LICENCE", regex: /\b[A-Z]{2}[\s-]?\d{2}[\s-]?(?:19|20)\d{2}[\s-]?\d{7}\b/g, confidence: 0.88 }
];

// ------------------------------------------------------------------ fakes

const BY_CONCEPT = new Map(IDENTIFIER_CONCEPTS.map((c) => [c.concept, c]));

/** Format-preserving fake for a catalogue concept, or null when the concept is not in the catalogue */
export function identifierFake(concept: string, seed: string, real: string): string | null {
  const def = BY_CONCEPT.get(concept);
  if (concept === "ClinicalDate") return generaliseToYear(real);
  if (concept === "AgeOver89") return "90+";
  if (!def?.fake) return null;
  const r = makeRng(seed);
  for (let i = 0; i < 2000; i++) {
    const v = def.fake(r, real);
    if (!def.valid || def.valid(v)) return v;
  }
  return def.fake(r, real);
}

/** Generic generalisation for a user "generalise" rule: numbers to a magnitude band, dates to the year */
export function generaliseValue(v: unknown): string | null {
  const s = String(v ?? "").trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}|^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}$/.test(s)) return generaliseToYear(s);
  const num = typeof v === "number" ? v : /^[^\d-]{0,4}-?[\d,]+(?:\.\d+)?[^\d]{0,4}$/.test(s) ? Number(s.replace(/[^\d.-]/g, "")) : NaN;
  if (!Number.isFinite(num)) return null;
  const n = Math.abs(num);
  if (n < 10) return num < 0 ? "-10-0" : "0-10";
  const p = 10 ** Math.floor(Math.log10(n));
  const low = Math.floor(n / p) * p;
  const fmt = (x: number) => x.toLocaleString("en-US");
  return `${num < 0 ? "-" : ""}${fmt(low)}-${fmt(low + p)}`;
}

export function generaliseToYear(real: string): string {
  const y = real.match(/\b(1[89]\d{2}|20\d{2})\b/);
  if (y) return y[1];
  const short = real.match(/[/.-](\d{2})$/);
  return short ? `${Number(short[1]) > 40 ? "19" : "20"}${short[1]}` : "[DATE]";
}

/** International phone fake: keeps the country code and the layout, fictional 555-01xx for North America */
export function internationalPhoneFake(seed: string, real: string): string | null {
  const t = real.trim();
  // Indian mobile numbers keep the original generator
  if (/^(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}$/.test(t)) return null;
  const r = makeRng(seed);
  const nanp = /^\+?1[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}$/.test(t) || /^\(?\d{3}\)?[\s.-]?\d{3}[\s.-]\d{4}$/.test(t);
  if (nanp) {
    const lead = t.startsWith("+1") || /^1[\s.-]/.test(t) ? "1" : "";
    // 555-0100..0199 is reserved for fiction; skip it when the real number already uses 555
    const exchange = /555/.test(t) ? `${2 + r.int(8)}${r.digits(2)}` : "555";
    const line = exchange === "555" ? `01${r.digits(2)}` : r.digits(4);
    return applyLayout(t, `${lead}${2 + r.int(8)}${r.digits(2)}${exchange}${line}`);
  }
  const cc = t.match(/^\+(\d{1,3})(?=[\s.(-])/)?.[1] ?? (t.startsWith("+") ? t.slice(1, 3) : "");
  return cc ? `+${cc}${shapeLike(r, t.slice(cc.length + 1))}` : shapeLike(r, t);
}

/** Postcode fake for non-Indian formats: US ZIPs keep the first 3 digits (HIPAA Safe Harbor), others keep the area letters */
export function postcodeFake(seed: string, real: string): string | null {
  const t = real.trim();
  if (/^[1-9]\d{5}$/.test(t)) return null; // Indian PIN: existing generator
  const r = makeRng(seed);
  if (/^\d{5}(?:-\d{4})?$/.test(t)) return `${t.slice(0, 3)}${r.digits(2)}${t.length > 5 ? `-${r.digits(4)}` : ""}`;
  const area = t.match(/^[A-Za-z]{1,2}/)?.[0] ?? "";
  return area + shapeLike(r, t.slice(area.length));
}

export function ipv6Fake(seed: string): string {
  const r = makeRng(seed);
  return `2001:db8:${r.letters(4, "0123456789abcdef")}:${r.letters(4, "0123456789abcdef")}::${r.letters(4, "0123456789abcdef")}`;
}
