// SPDX-License-Identifier: AGPL-3.0-only
import { asciiDigits, englishLabels } from "./hindi.js";
import { profileEnabled } from "./compliance.js";
import { IDENTIFIER_PATTERNS } from "./identifiers.js";
import { RegexHit } from "./types.js";

export function luhnCheck(raw: string): boolean {
  const digits = raw.replace(/[\s-]/g, "");
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i]);
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

export function ibanMod97Check(raw: string): boolean {
  const clean = raw.replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(clean)) return false;
  const rearranged = clean.slice(4) + clean.slice(0, 4);
  let remainder = 0;
  for (const ch of rearranged) {
    const code = ch.charCodeAt(0);
    const expanded = code >= 65 && code <= 90 ? String(code - 55) : ch;
    for (const d of expanded) {
      remainder = (remainder * 10 + Number(d)) % 97;
    }
  }
  return remainder === 1;
}

/**
 * Convert an Excel 1900-system serial date number into ISO YYYY-MM-DD.
 * Accounts for Excel's intentional 1900 leap-year bug (serial 60 = 1900-02-29).
 */
export function excelSerialToIso(serial: number): string | null {
  if (!Number.isFinite(serial) || serial < 1 || serial > 2958465) return null;
  const wholeDays = Math.floor(serial);
  // Serial 60 in Excel is fake 1900-02-29; for days > 60 subtract 1 extra day from 1899-12-30 epoch
  const adjusted = wholeDays > 60 ? wholeDays - 1 : wholeDays;
  const epochUtc = Date.UTC(1899, 11, 31);
  const ms = epochUtc + adjusted * 86400000;
  const dt = new Date(ms);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function isLikelyExcelSerialDate(val: unknown): boolean {
  if (typeof val !== "number" || !Number.isFinite(val)) return false;
  // Dates roughly between 1950 (18264) and 2050 (54789)
  return val >= 18000 && val <= 60000;
}

interface PatternSpec {
  concept: string;
  regex: RegExp;
  baseConfidence: number;
  validator?: (m: string) => boolean;
  downgradeConfidence?: number;
  /** Capture group holding the sensitive part (e.g. only the password in a connection string).
   *  The regex must carry the `d` flag so group offsets are available. */
  group?: number;
  /** false: the place holds something else ("password: string"), so there is no finding at all */
  real?: (m: string) => boolean;
  /** required keyword just before the match (see identifiers.ts) */
  context?: RegExp;
  /**
   * For "local part @ domain" patterns: what must follow an "@" (sticky). The scan then goes from one "@"
   * to the next. Trying every letter of a long run that holds no address took seconds.
   */
  afterAt?: RegExp;
  /** one character of the part in front of that "@" */
  localChar?: RegExp;
  /** only active while one of these compliance profiles is on */
  profiles?: string[];
}

/** "Balance (INR): " or "Rs " just before a 6-digit number: an amount, not a PIN code */
const AMOUNT_BEFORE =
  /(?:\b(?:amount|amt|balance|total|sum|price|cost|fee|charges?|revenue|income|salary|spend|spent|limit|value|profit|loss|qty|quantity|count|score|units)(?:[ _]?\([^()\n]{1,12}\))?["']?[ \t]{0,3}(?:[:=]|is|of|was)?[ \t]{0,3}(?:₹|rs\.?|inr)?|₹|\brs\.?|\binr)[ \t]{0,3}$/i;

/** What stands after "password:" in code, forms and prose without being one */
const NOT_A_SECRET = [
  // a type, an empty value, a placeholder
  /^(?:str|string|bool|boolean|int|integer|number|text|char|bytes|any|object|array|null|none|nil|undefined|true|false|optional|required|hidden|include|password|passwd|secret|token|example|redacted|masked|changeme|unknown|return)(?=$|[\s|)\]}<>?[,:])/i,
  // types and fields in code: "privateKey: KeyObject", "apiKey: p.apiKey"
  /^(?:NodeJS\.)?(?:[A-Z][A-Za-z]*)?(?:Buffer|BufferView|KeyLike|KeyObject|BinaryLike|CryptoKey|PrivateKey|PublicKey)(?![A-Za-z0-9])/,
  /^!{0,2}[A-Za-z_$][\w$]*\.[\w$.]*(?:key|secret|password|pass|passphrase|token)$/i,
  /^(?:varchar|nvarchar|secretstr|z|yup|joi|proptypes|fields?|forms?|models?)(?:[.([]|$)/i,
  // a reference to where the value is kept, or code that fetches it
  /^(?:process|os|self|this|config|cfg|req|request|res|env|settings|args|opts|options|user|body|data|params|props|state|form|input|credentials?|secrets?|vault|results?)[.[?]/i,
  /^(?:\$\{|\$\(|\$[A-Za-z_]|\{\{|%\(|%[A-Z_]+%|<[^>]*>?$|\[|\{|\()/,
  /^(?:await|new|async|function|typeof)\b/,
  /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\(/,
  // prose: "password is required"; one word with a digit in it ("the-river-42") is a password
  /^(?:is|was|are|must|should|cannot|can|not|too|for|and|or|the|your|enter|case|at|reset|manager|policy|field|protected|wrong|incorrect|correct|invalid|valid|missing|empty|expired|stored|hashed|encrypted)(?![A-Za-z0-9])(?:\S*\s|[^\d\s]*$)/i,
  /\b(?:enter|your|must|please|forgot|required|invalid|incorrect|confirm)\b.* /i
];
/** False for types, references, placeholders and ordinary words that stand where a credential would */
export function looksLikeSecret(value: string): boolean {
  const v = value.trim().replace(/^["'`]|["'`]$/g, "");
  return v.length > 0 && !NOT_A_SECRET.some((rx) => rx.test(v));
}

/** names a credential is kept under, also inside a longer one: DB_PASSWORD, dbPassword, spring.datasource.password */
const SECRET_KEY = String.raw`(?:password|passwd|(?<![A-Za-z])pwd?|(?:wi-?fi|network)[_ -]?key|passphrase|(?:smtp|db|mail|ftp|user|admin|root|login|auth|wifi|email|mysql|pg|redis|proxy|sudo|ssh|vpn)[._-]?pass|secret(?:[_-]?(?:access[_-]?)?key)?|api[_-]?key|(?:access|auth|refresh|bot|session|bearer)[_-]?token|(?:private|encryption|signing|account)[_-]?key)`;
/** letters with a digit or a symbol, as passwords in a sentence have; "case-sensitive" has neither */
const MIXED = String.raw`(?=[^\s"',;]*[A-Za-z])(?=[^\s"',;]*[\d!#$%^&*?+=~])[^\s"',;<>]{4,}[^\s"',;.:<>)]`;

/** Extra credential formats. Concept "Secret" is tier 4 / suppress, so cloaking drops them. */
export const SECRET_PATTERNS: PatternSpec[] = [
  { concept: "Secret", baseConfidence: 0.995, regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----[\s\S]{16,}?-----END (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----/g },
  { concept: "Secret", baseConfidence: 0.98, regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g }, // JWT
  { concept: "Secret", baseConfidence: 0.99, regex: /\b(?:github_pat_[A-Za-z0-9_]{22,}|gh[ousr]_[A-Za-z0-9]{30,}|glpat-[A-Za-z0-9_-]{20,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{30,}|npm_[A-Za-z0-9]{36}|GOCSPX-[A-Za-z0-9_-]{20,}|xapp-[A-Za-z0-9-]{20,})\b/g },
  { concept: "Secret", baseConfidence: 0.99, regex: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]{20,}/g },
  // Only the credential part of these is sensitive
  { concept: "Secret", baseConfidence: 0.99, group: 1, regex: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?|mssql|sqlserver):\/\/[^\s:@\/]+:([^\s@\/]{3,})@/dg },
  { concept: "Secret", baseConfidence: 0.99, group: 1, regex: /\b(?:AccountKey|SharedAccessKey|sig)=([A-Za-z0-9+\/%]{30,}={0,2})/dg },
  { concept: "Secret", baseConfidence: 0.97, group: 1, regex: /\bBearer\s+([A-Za-z0-9._~+\/-]{20,}=*)/dg },
  // password = "blue kettle river": the whole quoted text
  { concept: "Secret", baseConfidence: 0.965, group: 1, real: looksLikeSecret, regex: new RegExp(`${SECRET_KEY}["']?(?:\\s{0,20}(?::=|[:=])\\s{0,20}|["']?\\s{1,20}value=)["']([^"'\\r\\n]{4,200})["']`, "dgi") },
  { concept: "Secret", baseConfidence: 0.96, group: 1, real: looksLikeSecret, regex: new RegExp(`${SECRET_KEY}["']?\\s{0,20}[:=]\\s{0,20}["']?([^\\s"',;]{5,}[^\\s"',;.])`, "dgi") },
  // "my password is Sunflower42!", "Wifi password sunflower42", "password for the portal is ..."
  { concept: "Secret", baseConfidence: 0.955, group: 1, real: looksLikeSecret, regex: new RegExp(`\\b(?:password|passphrase|passcode|passwd|wi-?fi key|network key)(?![\\w-])(?:[ \\t]{1,3}for[ \\t]{1,3}(?:[\\w.-]+[ \\t]{1,3}){1,4}?(?=is\\b))?[ \\t]{0,3}(?:(?:is|was|to|now|has|been|set|changed|reset)[ \\t]{1,3}){0,5}[:=–-]?[ \\t]{0,3}["'\`]?(${MIXED})`, "dgi") },
  { concept: "Secret", baseConfidence: 0.955, group: 1, real: looksLikeSecret, regex: /\b(?:password|passphrase|passcode)[ \t]{1,3}(?:is|was|to)[ \t:]+["'`]([^"'`\r\n]{4,80})["'`]/dgi },
  { concept: "Secret", baseConfidence: 0.955, group: 1, real: looksLikeSecret, regex: /\bpasscode[ \t]{1,3}(?:is|:)[ \t]{0,3}([^\s"',;]+-[^\s"',;]*[^\s"',;.])/dgi },
  // "login: priya / Quiet#River9", "credentials admin:Quiet#River9", curl -u admin:..., sshpass -p ...
  { concept: "Secret", baseConfidence: 0.955, group: 1, regex: /\b(?:login|log in|credentials?|creds|sign[- ]?in|user(?:name)?)\b[ \t:=-]{1,3}(?:(?:is|are|with|as)[ \t]{1,3})?[\w.@+-]{2,40}[ \t]{0,3}[/|:][ \t]{0,3}((?=[^\s"',;]*[A-Za-z])(?=[^\s"',;]*\d)(?=[^\s"',;]*[A-Z!#$%^&*?])[^\s"',;/]{5,}[^\s"',;./)])/dgi },
  { concept: "Secret", baseConfidence: 0.955, group: 1, real: looksLikeSecret, regex: /\bcurl\b[^\r\n]{0,200}?[ \t](?:-u|--user)[ \t=]+["']?[\w.@-]{1,60}:([^\s"']{4,})/dgi },
  { concept: "Secret", baseConfidence: 0.955, group: 1, real: looksLikeSecret, regex: /\b(?:mysql|mysqldump|mysqladmin|mariadb)\b[^\r\n]{0,200}?[ \t]-p["']?([^\s"']{4,})/dgi },
  // a form or an e-mail with the value on the next line
  { concept: "Secret", baseConfidence: 0.955, group: 1, real: looksLikeSecret, regex: /\b(?:password|passphrase|passcode)[ \t]{0,3}:?[ \t]{0,3}\r?\n[ \t]{0,3}((?=[^\s"',;]*[A-Za-z])(?=[^\s"',;]*\d)[^\s"',;<>=(){}]{8,})(?=[ \t]{0,3}(?:\r?\n|$))/dgi },
  { concept: "Secret", baseConfidence: 0.955, group: 1, real: looksLikeSecret, regex: /\bidentified[ \t]{1,3}by[ \t]{1,3}["']([^"'\r\n]{4,80})["']/dgi },
  { concept: "Secret", baseConfidence: 0.955, group: 1, real: looksLikeSecret, regex: /(?<!\S)(?=\S{0,64}\d)(?=\S{0,64}[A-Za-z])([^\s"',;<>]{6,64})[ \t]{1,3}as[ \t]{1,3}(?:the|your|my|a|our)[ \t]{1,3}(?:\w{2,12}[ \t]{1,3})?password\b/dgi },
  { concept: "Secret", baseConfidence: 0.955, group: 1, real: looksLikeSecret, regex: /\bsshpass[ \t]+-p[ \t]*["']?([^\s"']{4,})/dgi }
];

const PATTERNS: PatternSpec[] = [
  ...SECRET_PATTERNS,
  {
    concept: "Secret",
    regex: /\b(?:sk-(?:proj-|live-|test-|ant-api\d+-)?[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/g,
    baseConfidence: 0.99
  },
  {
    concept: "Email",
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    afterAt: /[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/y,
    localChar: /[A-Za-z0-9._%+-]/,
    baseConfidence: 0.97
  },
  {
    concept: "Url",
    regex: /\bhttps?:\/\/[^\s"'<>]+/g,
    baseConfidence: 0.95
  },
  {
    concept: "GSTIN",
    regex: /\b\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b/g,
    baseConfidence: 0.96
  },
  {
    concept: "PAN",
    regex: /\b[A-Z]{5}\d{4}[A-Z]\b/g,
    baseConfidence: 0.94
  },
  {
    concept: "IFSC",
    regex: /\b[A-Z]{4}0[A-Z0-9]{6}\b/g,
    baseConfidence: 0.93
  },
  {
    concept: "IBAN",
    regex: /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g,
    baseConfidence: 0.96,
    validator: ibanMod97Check,
    downgradeConfidence: 0.45
  },
  {
    concept: "CardNumber",
    regex: /\b(?:\d[ -]?){13,19}\b/g,
    baseConfidence: 0.95,
    validator: luhnCheck,
    downgradeConfidence: 0.42
  },
  {
    // the same, when digits stand right in front of it ("qty 1 4111 1111 1111 1111"): the pattern above
    // would start at the "1" and miss the card
    concept: "CardNumber",
    regex: /\b(?:\d{13,19}|\d{4}([ -])\d{4}\1\d{4}\1\d{4})\b/g,
    baseConfidence: 0.95,
    validator: luhnCheck,
    downgradeConfidence: 0.42
  },
  {
    concept: "Aadhaar",
    regex: /\b[2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4}\b/g,
    baseConfidence: 0.88
  },
  {
    concept: "Phone",
    // not the last ten digits of a longer number (an account number)
    regex: /(?<!\d)(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}\b/g,
    baseConfidence: 0.91
  },
  {
    concept: "UPI",
    regex: /\b[A-Za-z0-9._-]{2,}@(?:okicici|okaxis|oksbi|okhdfcbank|okhdfc|ybl|paytm|upi|ibl|axl)\b/gi,
    afterAt: /(?:okicici|okaxis|oksbi|okhdfcbank|okhdfc|ybl|paytm|upi|ibl|axl)\b/iy,
    localChar: /[A-Za-z0-9._-]/,
    baseConfidence: 0.95
  },
  {
    concept: "VehicleNumber",
    regex: /\b[A-Z]{2}[\s-]?\d{1,2}[\s-]?[A-Z]{1,3}[\s-]?\d{4}\b/g,
    baseConfidence: 0.85
  },
  {
    concept: "IpAddress",
    regex: /\b(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\b/g,
    baseConfidence: 0.92
  },
  {
    concept: "Passport",
    regex: /\b[A-Z][1-9]\d{6,7}\b/g,
    baseConfidence: 0.72
  },
  {
    // a long number of its own with no label (an account, a reference): nobody writes amounts like this.
    // Not a timestamp in milliseconds (2020-2035), which logs and tool output are full of.
    concept: "RecordId",
    regex: /(?<![\w.,])\d{11,18}(?![\w.,])/g, // not part of a code or hex id (chatcmpl-9f3e...)
    baseConfidence: 0.8,
    real: (m: string) => !(m.length === 13 && Number(m) >= 1577836800000 && Number(m) < 2051222400000)
  },
  {
    concept: "Postcode",
    regex: /\b[1-9]\d{5}\b/g,
    baseConfidence: 0.55
  },
  ...IDENTIFIER_PATTERNS.map((p) => ({ concept: p.concept, regex: p.regex, baseConfidence: p.confidence, validator: p.validator, context: p.context, group: p.group, profiles: p.profiles }))
];

const CONTEXT_WINDOW = 48;
const anywhereCache = new Map<RegExp, RegExp>();
/** The context keyword without its end anchor, to test a whole text once */
function contextAnywhere(ctx: RegExp): RegExp {
  let rx = anywhereCache.get(ctx);
  if (!rx) {
    rx = new RegExp(ctx.source.replace(/\$\)?$/, (m) => (m === "$)" ? ")" : "")), ctx.flags.replace("g", ""));
    anywhereCache.set(ctx, rx);
  }
  return rx;
}
/** Catalogue identifiers: a failed checksum means "not this identifier", never a low-confidence hit */
const IDENTIFIER_SPECS = new Set(PATTERNS.slice(PATTERNS.length - IDENTIFIER_PATTERNS.length));

/** localhost, 127.x or [::1], bare or as a URL */
export const LOOPBACK = /^(?:https?:\/\/)?(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?:[:/?#]|$)/i;

const UPI_SPECS = PATTERNS.filter((p) => p.concept === "UPI");

/** Payment addresses ("meera.iyer@okhdfc"), whole */
export function detectPaymentAddresses(text: string): { match: string; start: number; end: number }[] {
  if (!text.includes("@")) return [];
  const out: { match: string; start: number; end: number }[] = [];
  for (const spec of UPI_SPECS) {
    spec.regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = nextMatch(spec, text)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      spec.regex.lastIndex = end;
      if (spec.context && !spec.context.test(text.slice(Math.max(0, start - 40), start))) continue;
      if (!out.some((o) => start < o.end && end > o.start)) out.push({ match: m[0], start, end });
    }
    spec.regex.lastIndex = 0;
  }
  return out;
}

/** The next match of a pattern; one with `afterAt` only looks at runs that end in an "@" with a domain after it */
function nextMatch(spec: PatternSpec, text: string): RegExpExecArray | null {
  if (!spec.afterAt || !spec.localChar) return spec.regex.exec(text);
  const from = spec.regex.lastIndex;
  for (let at = text.indexOf("@", from); at >= 0; at = text.indexOf("@", at + 1)) {
    spec.afterAt.lastIndex = at + 1;
    if (!spec.afterAt.test(text)) continue;
    let start = at;
    while (start > from && spec.localChar.test(text[start - 1])) start--;
    if (start === at) continue;
    spec.regex.lastIndex = start;
    const m = spec.regex.exec(text.slice(0, spec.afterAt.lastIndex + 1)); // one more character, for the word boundary
    if (m && m.index <= at) return m;
  }
  spec.regex.lastIndex = 0;
  return null;
}

/**
 * Digits of a decimal number: those after the point are a share or an average (0.9073569482288828), not a card, phone or PIN code:
 * a stand-in there would hand the AI a different number. "1.9876543210" may be a numbered list without a space,
 * so a short number with a whole part is not trusted to be a decimal, nor a `strong` find at the start of a line.
 */
export function isDecimalPart(text: string, start: number, end: number, strong: boolean): boolean {
  if (!/^\d+$/.test(text.slice(start, end))) return false;
  // 219500.50 is an amount, not the PIN code 219500 (pandas prints a PIN code as 411001.0)
  if (end - start === 6 && /^\.\d{2,20}(?![\w.])/.test(text.slice(end, end + 24))) return true;
  if (text[start - 1] !== ".") return false;
  let i = start - 1;
  while (i > 0 && start - i < 20 && /\d/.test(text[i - 1])) i--;
  const whole = text.slice(i, start - 1);
  const before = text[i - 1] ?? "";
  if (!whole ? /[^\s=:(,[<>"'\-+|/]/.test(before) : /[\p{L}\d._]/u.test(before)) return false; // "no.98450", "1.2.3"
  if (/^0*$/.test(whole)) return true;
  const listed = whole.length <= 3 && /(?:^|\n)[ \t]*$/.test(text.slice(Math.max(0, i - 40), i));
  if (listed && strong) return false;
  let to = end;
  while (to - start < 20 && /\d/.test(text[to] ?? "")) to++;
  // a computed number is written with 15 to 17 digits; six decimals are a rounded one
  return whole.length + to - start >= 15 || to - start < 10;
}

/** The value is in the text, and only as the decimals of a number */
export function onlyDecimals(text: string, value: string): boolean {
  if (!/^\d{4,}$/.test(value)) return false;
  let found = false;
  for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + value.length)) {
    if (!isDecimalPart(text, at, at + value.length, true)) return false;
    found = true;
  }
  return found;
}

export function detectRegexHits(source: string): RegexHit[] {
  if (!source || typeof source !== "string") return [];
  // Hindi: digits are read as 0-9 (same positions), and field labels in English by the rules that need one
  const text = asciiDigits(source);
  const labelled = englishLabels(text);
  const rawHits: RegexHit[] = [];

  for (const spec of PATTERNS) {
    if (spec.profiles && !profileEnabled(spec.profiles)) continue;
    // keyword-gated detectors: skip the scan entirely when the keyword is nowhere in the text
    if (spec.context && !contextAnywhere(spec.context).test(labelled)) continue;
    spec.regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = nextMatch(spec, text)) !== null) {
      const groupIdx = spec.group !== undefined ? (m as RegExpExecArray & { indices?: Array<[number, number] | undefined> }).indices?.[spec.group] : undefined;
      if (spec.group !== undefined && !groupIdx) continue;
      const matched = (groupIdx ? text.slice(groupIdx[0], groupIdx[1]) : m[0]).trim();
      if (!matched) continue;
      // Part of it is already swapped for a placeholder ("https://x.in/?email=__CLK_TOK_0__&phone=..."): it isn't
      // replaced as a whole, so it must not keep the phone number inside it from being found
      if (matched.includes("__CLK_TOK_")) continue;
      if (spec.real && !spec.real(matched)) continue;
      if (spec.concept === "Postcode" && !spec.context && /^\d{6}$/.test(matched) && AMOUNT_BEFORE.test(text.slice(Math.max(0, m.index - CONTEXT_WINDOW), m.index))) continue;
      if (spec.context) {
        const at = groupIdx ? groupIdx[0] : m.index;
        if (!spec.context.test(englishLabels(text.slice(Math.max(0, at - CONTEXT_WINDOW), at)))) continue;
      }
      // a loopback address (localhost, 127.x) is the same on every machine: nothing to hide
      if ((spec.concept === "Url" || spec.concept === "IpAddress") && LOOPBACK.test(matched)) continue;
      const valid = spec.validator ? spec.validator(matched) : true;
      if (!valid && IDENTIFIER_SPECS.has(spec)) continue;
      const confidence = valid ? spec.baseConfidence : (spec.downgradeConfidence ?? 0.4);
      // Avoid downgrading random short numbers into false-positive cards if Luhn fails & has spaces
      if (spec.concept === "CardNumber" && !valid && matched.replace(/[\s-]/g, "").length !== 16) {
        continue;
      }
      // Span must cover the trimmed match only: patterns like CardNumber can swallow a trailing
      // space, and replacing it would glue the fake to the next word (breaking decode).
      const start = groupIdx ? groupIdx[0] : m.index + (m[0].length - m[0].trimStart().length);
      if (spec.concept !== "Secret" && isDecimalPart(text, start, start + matched.length, valid && confidence >= 0.85)) continue;
      rawHits.push({
        concept: spec.concept,
        match: source.slice(start, start + matched.length),
        start,
        end: start + matched.length,
        confidence,
        validated: valid,
        ...(spec.context ? { contextual: true } : {})
      });
    }
  }

  // Resolve overlapping matches: prefer higher confidence, then longer match
  rawHits.sort((a, b) => {
    if (b.confidence !== a.confidence) return b.confidence - a.confidence;
    return (b.end - b.start) - (a.end - a.start);
  });

  const resolved: RegexHit[] = [];
  // Taken characters, rather than comparing every hit with every other one (slow with thousands of them)
  const taken = new Uint8Array(rawHits.length ? text.length : 0);
  for (const hit of rawHits) {
    if (taken.subarray(hit.start, hit.end).includes(1)) continue;
    taken.fill(1, hit.start, hit.end);
    resolved.push(hit);
  }
  return resolved.sort((a, b) => a.start - b.start);
}

export function detectPrimaryConceptForValue(val: string): RegexHit | null {
  const trimmed = val.trim();
  // a reading or a computed amount: its 12 decimals are not an Aadhaar number
  if (!trimmed || /^-?\d{1,15}\.\d+$/.test(trimmed)) return null;
  // a bare long number is "some identifier" only in running text: a column of them is typed by its header
  // and by the column checks (phone, account, customer ID), which know more
  const hits = detectRegexHits(trimmed).filter((h) => h.concept !== "RecordId");
  if (hits.length === 0) return null;
  const full = hits.find((h) => h.match === trimmed);
  if (full) return full;
  // A keyword-gated hit inside a longer cell ("DOB 03/15/1934 seen on ...") marks free text, not the column type
  // and so does a value that is only a small part of a sentence ("Call with ... at imran@x.com."): typing
  // the column by it would swap the whole paragraph for one fake email
  const partial = hits.filter((h) => !h.contextual && h.match.length >= trimmed.length * 0.5);
  if (partial.length === 0) return null;
  hits.length = 0;
  hits.push(...partial);
  hits.sort((a, b) => b.confidence - a.confidence);
  return hits[0];
}
