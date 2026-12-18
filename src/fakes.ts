// SPDX-License-Identifier: AGPL-3.0-only
import { asciiDigits, hindiDigits, hindiFake } from "./hindi.js";
import crypto from "node:crypto";
import { applyLayout, generaliseToYear, identifierFake, internationalPhoneFake, ipv6Fake, postcodeFake } from "./identifiers.js";
import { resolvePools } from "./pools.js";
import { excelSerialToIso, isLikelyExcelSerialDate } from "./regex.js";

const FIRST_NAMES = [
  "Aarav", "Vivaan", "Aditya", "Vihaan", "Arjun", "Sai", "Reyansh", "Ayaan",
  "Krishna", "Ishaan", "Shaurya", "Atharv", "Dhruv", "Kabir", "Ritvik", "Ananya",
  "Diya", "Saanvi", "Aadhya", "Kiara", "Myra", "Pari", "Ira", "Navya",
  "Meera", "Rohan", "Karan", "Nikhil", "Siddharth", "Tanvi", "Neha", "Pooja",
  "Priya", "Sneha", "Vikram", "Rahul", "Dev", "Riya", "Tara", "Zoya",
  "Pranav", "Harsh", "Yash", "Manav", "Nandini", "Kavya", "Shreya", "Gauri",
  "Om", "Kunal", "Varun", "Tushar", "Akash", "Deepak", "Suresh", "Ramesh",
  "Lakshmi", "Swati", "Bhavna", "Komal", "Nisha", "Radha", "Sonal", "pallavi"
].map((n) => n[0].toUpperCase() + n.slice(1));

const LAST_NAMES = [
  "Sharma", "Verma", "Gupta", "Patel", "Reddy", "Nair", "Iyer", "Menon",
  "Kulkarni", "Joshi", "Deshmukh", "Bhat", "Rao", "Chopra", "Kapoor", "Malhotra",
  "Mehta", "Shah", "Agarwal", "Singhal", "Jain", "Bansal", "Saxena", "Tiwari",
  "Mishra", "Pandey", "Dubey", "Choudhary", "Yadav", "Thakur", "Das", "Bose",
  "Sen", "Banerjee", "Chatterjee", "Mukherjee", "Dutta", "Kaur", "Gill", "Bhatia",
  "Khanna", "Arora", "Sethi", "Bajaj", "Mittal", "Garg", "Goyal", "Srinivasan"
];

const MIDDLE_INITIALS = "ABCDEFGHJKLMNPQRSTUVWXYZ".split("");

const STREETS = [
  "MG Road", "Brigade Road", "Indiranagar 100ft Rd", "Linking Road", "Park Street",
  "Banjara Hills Rd", "Anna Salai", "Connaught Place", "FC Road", "JM Road",
  "Koramangala 4th Block", "Jayanagar 3rd Block", "Ballygunge Circular", "Civil Lines",
  "Golf Course Rd", "Sohna Road", "SG Highway", "VIP Road", "Residency Road", "Church Street"
];

const CITIES_BY_STATE: Record<string, string[]> = {
  "KA": ["Bengaluru", "Mysuru", "Mangaluru", "Hubballi", "Belagavi", "Shivamogga", "Tumakuru", "Udupi"],
  "MH": ["Mumbai", "Pune", "Nagpur", "Nashik", "Thane", "Aurangabad", "Kolhapur", "Solapur"],
  "DL": ["New Delhi", "Dwarka", "Rohini", "Saket", "Karol Bagh", "Janakpuri", "Vasant Kunj", "Pitampura"],
  "TN": ["Chennai", "Coimbatore", "Madurai", "Tiruchirappalli", "Salem", "Vellore", "Erode", "Tirunelveli"],
  "TG": ["Hyderabad", "Warangal", "Nizamabad", "Karimnagar", "Khammam", "Ramagundam", "Mahbubnagar", "Nalgonda"],
  "GJ": ["Ahmedabad", "Surat", "Vadodara", "Rajkot", "Bhavnagar", "Jamnagar", "Gandhinagar", "Anand"],
  "WB": ["Kolkata", "Howrah", "Siliguri", "Durgapur", "Asansol", "Kharagpur", "Bardhaman", "Darjeeling"],
  "DEFAULT": ["Jaipur", "Lucknow", "Chandigarh", "Kochi", "Indore", "Bhopal", "Patna", "Bhubaneswar"]
};

const COMPANIES = [
  "Northstar Systems", "Bluepeak Analytics", "Crescent Logistics", "Vertex Cloudworks",
  "Horizon Retail", "Meridian Fintech", "Silverline Health", "Apex Manufacturing",
  "Cascade Ventures", "Summit Solutions", "Beacon Consulting", "harbor Dynamics",
  "Oakridge Technologies", "Solstice Energy", "Cedar Supply Co", "Cobalt Labs"
].map((c) => c[0].toUpperCase() + c.slice(1));

/** Base pools widened by SWAPARANG_FAKE_LOCALES / SWAPARANG_FAKE_POOLS (see pools.ts); default "in" keeps them as is */
const POOLS = resolvePools({ first: FIRST_NAMES, last: LAST_NAMES, streets: STREETS, companies: COMPANIES, cities: CITIES_BY_STATE.DEFAULT });

const RESERVED_EMAIL_DOMAINS = ["example.com", "example.in", "example.org"];

/**
 * Mailbox providers millions of people share: the domain says nothing about who someone is, so a
 * fake keeps it (only the part before "@" is replaced). The model then sees the same kind of address
 * the person wrote, and what it says about it ("a Gmail address") stays true once decoded.
 */
const PUBLIC_MAIL_DOMAINS = new Set(
  ("gmail.com googlemail.com outlook.com hotmail.com live.com msn.com yahoo.com yahoo.in yahoo.co.in yahoo.co.uk ymail.com " +
    "icloud.com me.com mac.com aol.com proton.me protonmail.com pm.me zoho.com zohomail.in rediffmail.com gmx.com gmx.de gmx.net " +
    "web.de yandex.com yandex.ru mail.com mail.ru qq.com 163.com 126.com naver.com fastmail.com hey.com tutanota.com").split(/\s+/)
);

/** Reserved for documentation and tests (RFC 2606 / 6761): never anyone's real mailbox */
function isReservedDomain(domain: string): boolean {
  return /(^|\.)example(\.(com|net|org|in))?$/.test(domain) || /\.(test|invalid|localhost|example)$/.test(domain);
}

/**
 * An email domain that identifies no one (a public mailbox provider, or a reserved example domain):
 * the no-leak check compares only the part before "@" when the real address is on one of these.
 */
export function isNonIdentifyingEmailDomain(domain: string): boolean {
  const d = domain.trim().toLowerCase();
  return PUBLIC_MAIL_DOMAINS.has(d) || isReservedDomain(d);
}

/** The fake's domain: a public provider is kept; an example domain gets another one (not .test or
 * .invalid, which models comment on and which would then be wrong about the real address once decoded);
 * any other domain (an employer's, a school's) gets a reserved example domain */
function fakeEmailDomain(realDomain: string, b: Buffer): string {
  if (PUBLIC_MAIL_DOMAINS.has(realDomain)) return realDomain;
  const pool = isReservedDomain(realDomain) ? RESERVED_EMAIL_DOMAINS.filter((d) => d !== realDomain) : RESERVED_EMAIL_DOMAINS;
  return pool[seededInt(b, 10, pool.length)];
}

function seededHashBytes(seed: string, attempt = 0): Buffer {
  return crypto.createHash("sha256").update(`${seed}::attempt=${attempt}`).digest();
}

function seededInt(bytes: Buffer, offset: number, mod: number): number {
  const val = bytes.readUInt32BE(offset % (bytes.length - 4));
  return val % mod;
}

function computeLuhnCheckDigit(prefix15: string): string {
  let sum = 0;
  let alt = true;
  for (let i = prefix15.length - 1; i >= 0; i--) {
    let n = Number(prefix15[i]);
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return String((10 - (sum % 10)) % 10);
}

function computeIbanCheckDigits(country: string, bban: string): string {
  const rearranged = `${bban}${country}00`;
  let rem = 0;
  for (const ch of rearranged) {
    const code = ch.charCodeAt(0);
    const expanded = code >= 65 && code <= 90 ? String(code - 55) : ch;
    for (const d of expanded) {
      rem = (rem * 10 + Number(d)) % 97;
    }
  }
  return String(98 - rem).padStart(2, "0");
}

export interface FakeContext {
  identitySeed: string;
  fakePan?: string;
  fakeCompany?: string;
  stateCode?: string;
  realValue: string;
}

export function inferIndianStatePrefix(val: string): string {
  const upper = val.trim().toUpperCase();
  if (upper.includes("BENGALURU") || upper.includes("BANGALORE") || upper.includes("MYSURU") || upper.includes("KARNATAKA") || upper.startsWith("56")) return "KA";
  if (upper.includes("MUMBAI") || upper.includes("PUNE") || upper.includes("MAHARASHTRA") || upper.startsWith("40") || upper.startsWith("41")) return "MH";
  if (upper.includes("DELHI") || upper.startsWith("11")) return "DL";
  if (upper.includes("CHENNAI") || upper.includes("TAMIL") || upper.startsWith("60")) return "TN";
  if (upper.includes("HYDERABAD") || upper.includes("TELANGANA") || upper.startsWith("50")) return "TG";
  if (upper.includes("AHMEDABAD") || upper.includes("SURAT") || upper.includes("GUJARAT") || upper.startsWith("38")) return "GJ";
  if (upper.includes("KOLKATA") || upper.includes("BENGAL") || upper.startsWith("70")) return "WB";
  return "DEFAULT";
}

export function generateFakeForConcept(
  concept: string,
  seed: string,
  ctx: FakeContext,
  attempt = 0
): string {
  // a number written in Devanagari digits gets its stand-in in them too
  if (/[०-९]/.test(ctx.realValue)) return hindiDigits(generateFakeForConcept(concept, seed, { ...ctx, realValue: asciiDigits(ctx.realValue) }, attempt));
  const b = seededHashBytes(seed, attempt);
  const inHindi = hindiFake(concept, ctx.realValue, (n, at) => seededInt(b, at, n), attempt);
  if (inHindi) return inHindi;
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const digits = (count: number, off = 0): string => {
    let out = "";
    for (let i = 0; i < count; i++) {
      out += String(b[(off + i) % b.length] % 10);
    }
    return out;
  };
  const alpha = (count: number, off = 0): string => {
    let out = "";
    for (let i = 0; i < count; i++) {
      out += letters[b[(off + i) % b.length] % letters.length];
    }
    return out;
  };

  const first = POOLS.first[seededInt(b, 0, POOLS.first.length)];
  const last = POOLS.last[seededInt(b, 4, POOLS.last.length)];
  const mid = MIDDLE_INITIALS[seededInt(b, 8, MIDDLE_INITIALS.length)];

  // Global identifier catalogue (national IDs, HIPAA / GDPR identifiers): format-preserving fakes
  const catalogued = identifierFake(concept, `${seed}::attempt=${attempt}`, ctx.realValue);
  if (catalogued !== null) return catalogued;

  switch (concept) {
    case "PersonName": {
      if (attempt === 0) return `${first} ${last}`;
      if (attempt <= 4) return `${first} ${mid}. ${last}`;
      return `${first} ${last}-${String(seededInt(b, 12, 900) + 100)}`;
    }
    case "Email": {
      const realDomain = (ctx.realValue.split("@")[1] ?? "").trim().toLowerCase();
      const domain = fakeEmailDomain(realDomain, b);
      const tag = attempt === 0 ? "" : `.${seededInt(b, 14, 999)}`;
      return `${first.toLowerCase()}.${last.toLowerCase()}${tag}@${domain}`;
    }
    case "Phone": {
      const intl = internationalPhoneFake(`${seed}::attempt=${attempt}`, ctx.realValue);
      if (intl) return intl;
      const lead = ["6", "7", "8", "9"][b[2] % 4];
      return `+91${lead}${digits(9, 3)}`;
    }
    case "StreetAddress": {
      const num = (seededInt(b, 2, 899) + 10);
      const street = POOLS.streets[seededInt(b, 6, POOLS.streets.length)];
      const suffix = attempt > 0 ? ` Apt ${attempt + 1}` : "";
      return `${num} ${street}${suffix}`;
    }
    case "City": {
      const st = ctx.stateCode || inferIndianStatePrefix(ctx.realValue);
      const pool = st === "DEFAULT" ? POOLS.cities : CITIES_BY_STATE[st] || POOLS.cities;
      if (attempt < pool.length) return pool[(seededInt(b, 0, pool.length) + attempt) % pool.length];
      return `${pool[seededInt(b, 0, pool.length)]} Sector ${attempt}`;
    }
    case "Postcode": {
      const foreign = postcodeFake(`${seed}::attempt=${attempt}`, ctx.realValue);
      if (foreign) return foreign;
      const trimmed = ctx.realValue.trim();
      const prefix = /^\d{2}/.test(trimmed) ? trimmed.slice(0, 2) : "56";
      return `${prefix}${digits(4, 5)}`;
    }
    case "PAN": {
      return `${alpha(3, 0)}P${alpha(1, 3)}${digits(4, 4)}${alpha(1, 8)}`;
    }
    case "GSTIN": {
      const stDigits = /^\d{2}/.test(ctx.realValue) ? ctx.realValue.slice(0, 2) : "29";
      const pan = ctx.fakePan || `${alpha(3, 0)}P${alpha(1, 3)}${digits(4, 4)}${alpha(1, 8)}`;
      return `${stDigits}${pan}1Z${alpha(1, 10)}`;
    }
    case "Aadhaar": {
      const firstDigit = String((b[0] % 8) + 2);
      const raw = `${firstDigit}${digits(11, 1)}`;
      return ctx.realValue.includes(" ")
        ? `${raw.slice(0, 4)} ${raw.slice(4, 8)} ${raw.slice(8, 12)}`
        : raw;
    }
    case "SSN": {
      return `9${digits(2, 1)}-${digits(2, 3)}-${digits(4, 5)}`;
    }
    case "CardNumber": {
      const p15 = `4${digits(14, 2)}`;
      const check = computeLuhnCheckDigit(p15);
      const full = `${p15}${check}`;
      return /[\s-]/.test(ctx.realValue) ? applyLayout(ctx.realValue, full) : full;
    }
    case "BankAccount": {
      return `${(b[0] % 8) + 1}${digits(11, 1)}`;
    }
    case "IFSC": {
      return `SYN${alpha(1, 1)}0${digits(6, 3)}`;
    }
    case "IBAN": {
      const country = /^[A-Z]{2}/.test(ctx.realValue.toUpperCase()) ? ctx.realValue.slice(0, 2).toUpperCase() : "DE";
      const bban = `${digits(14, 2)}`;
      const chk = computeIbanCheckDigits(country, bban);
      return `${country}${chk}${bban}`;
    }
    case "Passport": {
      return `${alpha(1, 0)}${(b[1] % 8) + 1}${digits(6, 2)}`;
    }
    case "CustomerId": {
      const m = ctx.realValue.match(/^([A-Za-z_-]+)/);
      const prefix = m ? m[1] : "CUST-";
      return `${prefix}${1000 + seededInt(b, 0, 89999)}`;
    }
    case "EmployeeId": {
      return `EMP-${1000 + seededInt(b, 1, 8999)}`;
    }
    case "CompanyName": {
      const base = POOLS.companies[seededInt(b, 0, POOLS.companies.length)];
      return attempt === 0 ? `${base} Pvt Ltd` : `${base} Group ${attempt + 1}`;
    }
    case "HealthId": {
      return `HLTH-${digits(4, 0)}-${digits(4, 4)}`;
    }
    case "Username": {
      return `${first.toLowerCase()}_${last.toLowerCase()}${seededInt(b, 2, 99)}`;
    }
    case "Url": {
      const dom = RESERVED_EMAIL_DOMAINS[seededInt(b, 3, RESERVED_EMAIL_DOMAINS.length)];
      return `https://portal.${dom}/ref/${digits(6, 4)}`;
    }
    case "IpAddress": {
      if (ctx.realValue.includes(":")) return ipv6Fake(`${seed}::attempt=${attempt}`);
      // RFC 5737 TEST-NET-3 documentation range 203.0.113.0/24
      return `203.0.113.${(b[0] % 250) + 1}`;
    }
    case "VehicleNumber": {
      return `KA${String((b[0] % 50) + 1).padStart(2, "0")}${alpha(2, 1)}${digits(4, 3)}`;
    }
    case "UPI": {
      return `${first.toLowerCase()}.${digits(4, 2)}@exampleupi`;
    }
    case "SKU": {
      return `SKU-${alpha(3, 0)}-${digits(4, 3)}`;
    }
    case "SupplierName": {
      const base = POOLS.companies[seededInt(b, 1, POOLS.companies.length)];
      return attempt === 0 ? `${base} Supply` : `${base} Supply ${attempt + 1}`;
    }
    case "VendorCost": {
      const numeric = Number(String(ctx.realValue).replace(/[^0-9.]/g, ""));
      if (!Number.isFinite(numeric) || numeric <= 0) return "[GENERALISED:CostBand]";
      const low = Math.floor(numeric / 500) * 500;
      const high = low + 500;
      return `COST ${low}-${high}`;
    }
    case "StockLevel": {
      const numeric = Number(String(ctx.realValue).replace(/[^0-9.]/g, ""));
      if (!Number.isFinite(numeric) || numeric < 0) return "[GENERALISED:StockBand]";
      const low = Math.floor(numeric / 100) * 100;
      const high = low + 100;
      return `UNITS ${low}-${high}`;
    }
    case "Salary": {
      const numeric = Number(String(ctx.realValue).replace(/[^0-9.]/g, ""));
      if (!Number.isFinite(numeric) || numeric <= 0) return "[GENERALISED:Band-Unknown]";
      const low = Math.floor(numeric / 50000) * 50000;
      const high = low + 50000;
      return `INR ${low.toLocaleString("en-IN")}-${high.toLocaleString("en-IN")}`;
    }
    case "DateOfBirth": {
      const numVal = Number(ctx.realValue);
      let iso = ctx.realValue;
      if (isLikelyExcelSerialDate(numVal)) {
        iso = excelSerialToIso(numVal) ?? ctx.realValue;
      }
      const yrMatch = String(iso).match(/\b(19\d{2}|20\d{2})\b/);
      return yrMatch ? `Born ${yrMatch[1]}` : "[GENERALISED:BirthYear]";
    }
    case "Date": {
      // only reached when a compliance profile (HIPAA) generalises dates
      const numVal = Number(ctx.realValue);
      return generaliseToYear(isLikelyExcelSerialDate(numVal) ? excelSerialToIso(numVal) ?? ctx.realValue : ctx.realValue);
    }
    case "Secret":
      return "[SUPPRESSED]";
    case "HealthDetail":
      return `TOK-HEALTH-${digits(5, 0)}`;
    default:
      return `TOK-${alpha(3, 0)}-${digits(4, 3)}`;
  }
}
