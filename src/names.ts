// SPDX-License-Identifier: AGPL-3.0-only
import { isNonPiiTerm, nameGender } from "@openmasq/redact";

/**
 * Offline, rules-only person-name detector for free text (no NER model required).
 *
 * A run of 1-4 TitleCase words counts as a person name when ANY of these holds:
 *   - it follows an honorific (Mr, Dr, Shri, Smt, ...)            -> 1+ words
 *   - its last word is a known surname (Sharma, Nair, Patel, ...) -> 2+ words
 *   - its first word is a known gendered first name               -> 2+ words
 *   - it follows a person cue ("referred by", "s/o", "patient")   -> 2+ words
 * and no word in it is a generic/org/place/time word.
 *
 * Errs toward cloaking: a false positive becomes a reversible fake name that decodes back.
 */

export interface NameHit {
  match: string;
  start: number;
  end: number;
}

const HONORIFICS = new Set(
  ["mr", "mrs", "ms", "miss", "mx", "dr", "prof", "shri", "sri", "smt", "kumari", "km", "er", "adv", "capt", "col", "maj", "lt", "justice", "sir", "madam"].map((s) => s)
);

const SURNAMES = new Set(
  [
    // North / West
    "sharma", "verma", "gupta", "mehta", "patel", "shah", "singh", "kumar", "jain", "agarwal", "aggarwal", "agrawal",
    "joshi", "mishra", "pandey", "tiwari", "dubey", "trivedi", "chaturvedi", "srivastava", "saxena", "yadav", "chauhan",
    "rathore", "thakur", "rajput", "kapoor", "khanna", "malhotra", "chopra", "bhatia", "arora", "sethi", "gill",
    "sandhu", "dhillon", "grewal", "bajwa", "ahluwalia", "kohli", "bansal", "goel", "goyal", "mittal", "singhal",
    "desai", "parikh", "modi", "bhatt", "dave", "vyas", "kulkarni", "deshpande", "deshmukh", "patil", "pawar",
    "jadhav", "shinde", "gaikwad", "chavan", "more", "kale", "gokhale", "apte", "bhosale", "naik", "sawant",
    // East
    "das", "bose", "ghosh", "sen", "roy", "dutta", "datta", "banerjee", "chatterjee", "mukherjee", "bhattacharya",
    "chakraborty", "ganguly", "sinha", "mohanty", "panda", "mahapatra", "behera", "sahu", "barua", "bora",
    // South
    "reddy", "rao", "naidu", "nair", "menon", "pillai", "iyer", "iyengar", "krishnan", "subramanian", "raman",
    "hegde", "shetty", "kamath", "pai", "gowda", "murthy", "prasad", "rajan", "varghese", "thomas", "kurian",
    "chandran", "venkatesh", "srinivasan", "narayanan", "balakrishnan", "gopal", "nambiar", "warrier",
    // Muslim / Christian / Parsi / other common
    "khan", "ali", "ahmed", "ahmad", "hussain", "sheikh", "siddiqui", "qureshi", "ansari", "syed", "mirza", "baig",
    "fernandes", "fernandez", "dsouza", "d'souza", "pereira", "rodrigues", "gomes", "almeida", "lobo", "mascarenhas",
    "irani", "wadia", "mistry", "bharucha",
    // International common
    "smith", "johnson", "williams", "brown", "jones", "garcia", "miller", "davis", "rodriguez", "martinez", "wilson",
    "anderson", "taylor", "moore", "jackson", "martin", "thompson", "harris", "clark", "lewis",
    "walker", "allen", "wright", "scott", "adams", "nelson",
    "campbell", "mitchell", "roberts", "carter", "phillips", "evans", "turner", "parker", "collins", "edwards",
    "stewart", "morris", "murphy", "rogers", "morgan", "peterson", "kelly", "howard",
    "muller", "schmidt", "schneider", "fischer", "weber", "meyer", "wagner", "becker", "dubois", "bernard", "rossi",
    "russo", "ferrari", "kim", "park", "chen", "wang", "zhang", "liu", "nguyen", "tanaka", "suzuki", "sato"
  ]
);

// Words that rule a run out as a person name (orgs, places, departments, time, documents)
const DENY = new Set(
  [
    "team", "department", "dept", "support", "billing", "sales", "service", "services", "care", "desk", "office",
    "branch", "bank", "ltd", "limited", "pvt", "private", "corp", "corporation", "inc", "llc", "llp", "co", "company",
    "labs", "group", "holdings", "industries", "enterprises", "solutions", "technologies", "systems", "foundation",
    "trust", "university", "college", "school", "hospital", "clinic", "ministry", "government", "council", "court",
    "road", "street", "lane", "nagar", "colony", "sector", "block", "tower", "plaza", "park", "garden", "avenue",
    "city", "state", "district", "india", "new", "north", "south", "east", "west", "central", "airport", "station",
    "mumbai", "delhi", "bengaluru", "bangalore", "chennai", "kolkata", "hyderabad", "pune", "ahmedabad", "jaipur",
    "lucknow", "karnataka", "maharashtra", "kerala", "tamil", "nadu", "bengal", "gujarat", "rajasthan", "pradesh",
    "uttar", "madhya", "andhra", "telangana", "punjab", "haryana", "bihar", "odisha", "assam", "goa",
    "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "january", "february", "march",
    "april", "may", "june", "july", "august", "september", "october", "november", "december", "today", "tomorrow",
    "invoice", "ticket", "order", "account", "report", "request", "refund", "payment", "review", "status", "update",
    "customer", "client", "user", "admin", "manager", "director", "officer", "lead", "head", "agent", "executive",
    "patient", "nominee", "guardian", "applicant", "candidate", "employee", "spouse", "father", "mother", "husband",
    "wife", "contact", "attn", "attention", "name",
    // form and record status values ("Status: Active", "KYC: Verified"): read as names by the local models
    "active", "inactive", "pending", "approved", "rejected", "declined", "closed", "open", "verified", "unverified",
    "completed", "complete", "cancelled", "canceled", "blocked", "suspended", "expired", "valid", "invalid", "dormant",
    "resolved", "escalated", "overdue", "paid", "unpaid", "due", "yes", "no", "male", "female", "married", "unmarried",
    "since", "balance", "amount", "total", "remarks", "signature", "details", "form",
    // ID documents and banking words ("Aadhaar 4821...", "KYC verified"); acronyms are in ACRONYMS below
    "aadhaar", "aadhar", "verification", "verified", "passport", "voter", "licence", "license", "card", "deposit", "cheque",
    "please", "thanks", "thank", "regards", "dear", "hello", "hi", "note", "notes", "the", "and", "for", "with"
  ]
);

// Words that end a company name and are nobody's surname: "delivers fabric to Meridian Textiles" is not a
// person. Words that are also surnames (Steel, Mills, Banks, Glass) stay out, so those people stay hidden.
const BUSINESS = new Set(
  [
    "textiles", "garments", "apparels", "fabrics", "foods", "beverages", "dairy", "farms", "agro", "logistics", "transport",
    "transports", "couriers", "shipping", "airlines", "airways", "traders", "trading", "exports", "imports", "stores",
    "retail", "supermarket", "distributors", "suppliers", "jewellers", "jewelers", "furniture", "furnitures", "analytics",
    "software", "infotech", "telecom", "networks", "communications", "media", "publishers", "publications", "electronics",
    "electricals", "engineering", "engineers", "motors", "automobiles", "automotive", "chemicals", "plastics", "polymers",
    "packaging", "fertilizers", "fertilisers", "cements", "petroleum", "energy", "infrastructure", "constructions",
    "construction", "builders", "developers", "properties", "realty", "pharma", "pharmaceuticals", "healthcare",
    "diagnostics", "laboratories", "hotels", "restaurants", "consultancy", "consultants", "consulting", "associates",
    "partners", "agencies", "ventures", "investments", "securities", "finance", "insurance"
  ]
);

// Sentence-initial verbs / question words: trimmed from the front of a run ("Check Aarav Sharma",
// "Did Priya Nair"), but not a reason to reject the rest of the run.
const LEAD_ONLY = new Set(
  [
    "check", "show", "find", "get", "list", "tell", "ask", "call", "email", "send", "give", "update", "add",
    "remove", "delete", "create", "verify", "confirm", "search", "lookup", "fetch", "summarise", "summarize",
    "who", "what", "where", "when", "why", "how", "which", "whose", "is", "are", "was", "were", "did", "does",
    "do", "can", "could", "should", "would", "will", "has", "have", "had", "let", "kindly", "pls", "also", "then",
    "so", "but", "if", "about", "regarding", "re", "fwd", "fw", "per", "via", "all", "any", "every", "each", "our",
    "your", "my", "his", "her", "their", "this", "that", "these", "those"
  ]
);

// Last words of things: "the Blue Line", "the Grace Hotel" are nobody, though Blue and Grace are first
// names. Counts only after "the", and never against a known surname, a title or a cue.
const THINGS = new Set(
  [
    "line", "lines", "loop", "route", "express", "bridge", "tunnel", "river", "valley", "square", "museum", "library",
    "theatre", "theater", "palace", "festival", "award", "awards", "prize", "cup", "trophy", "league", "project",
    "programme", "program", "plan", "edition", "app", "book", "show", "movie", "film", "album", "series", "shop", "cafe",
    "club", "hotel", "restaurant", "building", "mall", "house", "room", "hall", "pass", "ticket", "menu", "button"
  ]
);

const CUE_BEFORE =
  /(?:referred\s+by|ref(?:\.|erred)?\s+by|by|from|with|to|contact(?:ed)?|called|met|spoke\s+(?:to|with)|cc|attn:?|attention:?|customer|client|patient|nominee|guardian|applicant|employee|candidate|father|mother|husband|wife|spouse|son\s+of|daughter\s+of|s\/o|d\/o|w\/o|c\/o|name:?)\s+$/i;
const HONORIFIC_BEFORE = new RegExp(`(?:^|[^A-Za-z])(?:${[...HONORIFICS].join("|")})\\.?\\s+$`, "i");

const TOKEN = String.raw`[A-Z][a-z]+(?:['\-][A-Za-z]+)?`;
// a middle initial ("John A Sample", "Priya K. Nair") sits inside the run; the span keeps it
const RUN = new RegExp(String.raw`(?<![A-Za-z0-9_])${TOKEN}(?:\s+(?:[A-Z]\.?\s+)?${TOKEN}){0,4}(?![A-Za-z0-9_])`, "g");

const norm = (w: string) => w.toLowerCase().replace(/[^a-z']/g, "");

/** Words that are never a person name on their own (question words, verbs, places, org words...). */
// Document, banking and tax acronyms. Common words only in capitals: "PAN" is the tax ID, "Pan" and
// "Tan" are surnames, so the lower-case forms stay possible names.
const ACRONYMS = new Set(
  [
    "kyc", "ekyc", "pan", "uidai", "ifsc", "micr", "upi", "vpa", "neft", "rtgs", "imps", "nach", "gst", "gstin",
    "tan", "cin", "din", "uan", "epf", "esic", "otp", "cvv", "atm", "emi", "fd", "rd", "ppf", "nri", "pin", "id"
  ]
);

export function isNameStopword(word: string): boolean {
  const n = norm(word);
  if (ACRONYMS.has(n) && /^[A-Z]+$/.test(word.trim())) return true;
  return DENY.has(n) || BUSINESS.has(n) || LEAD_ONLY.has(n) || HONORIFICS.has(n) || isNonPiiTerm(word, "PERSON");
}

/** The text just before a position: a title or a cue is short, and rereading everything per name is slow in a long text */
const before = (text: string, at: number) => text.slice(Math.max(0, at - 100), at);

/** A first name or surname on the lists, whatever its case */
export const isKnownName = (word: string): boolean => SURNAMES.has(norm(word)) || nameGender(word) !== null;

export function detectPersonNames(text: string): NameHit[] {
  if (!text || !/[A-Z][a-z]/.test(text)) return [];
  const hits: NameHit[] = [];
  RUN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = RUN.exec(text)) !== null) {
    // Tokenize the run with offsets
    const tokens: Array<{ word: string; start: number }> = [];
    const tokRx = new RegExp(TOKEN, "g");
    let t: RegExpExecArray | null;
    while ((t = tokRx.exec(m[0])) !== null) tokens.push({ word: t[0], start: m.index + t.index });

    // Leading honorific inside the run ("Mr Rahul Mehta")
    let honorific = HONORIFIC_BEFORE.test(before(text, m.index));
    while (tokens.length > 0 && HONORIFICS.has(norm(tokens[0].word))) {
      honorific = true;
      tokens.shift();
    }
    // Leading generic words ("Customer Aarav Sharma", "Dear Priya Nair") are context, not name
    let cue = CUE_BEFORE.test(before(text, tokens[0]?.start ?? m.index));
    while (tokens.length > 0 && (DENY.has(norm(tokens[0].word)) || LEAD_ONLY.has(norm(tokens[0].word)))) {
      if (CUE_BEFORE.test(`${tokens[0].word} `)) cue = true;
      tokens.shift();
    }
    if (tokens.length === 0 || tokens.length > 4) continue;
    // Possessive belongs to the sentence, not the name: "Arjun Mehta's card" -> "Arjun Mehta" so it
    // maps to the same vault entry (and fake) as the name column, and "'s" stays in the text
    const last = tokens[tokens.length - 1];
    if (/'s$/i.test(last.word) && last.word.length > 3) tokens[tokens.length - 1] = { word: last.word.slice(0, -2), start: last.start };
    if (tokens.some((tk) => DENY.has(norm(tk.word)))) continue;
    // A company name: drop its business words. "to" or "by" in front then says nothing about a person,
    // but an owner's name inside it ("Rajesh Sharma Textiles") is still one
    while (tokens.length > 0 && BUSINESS.has(norm(tokens[tokens.length - 1].word))) {
      tokens.pop();
      cue = false;
    }
    if (tokens.length === 0) continue;

    const words = tokens.map((tk) => tk.word);
    const span = text.slice(tokens[0].start, tokens[tokens.length - 1].start + words[words.length - 1].length);
    if (isNonPiiTerm(span, "PERSON")) continue;

    const multi = words.length >= 2;
    const thing = THINGS.has(norm(words[words.length - 1])) && /(?:^|[^A-Za-z])the\s+$/i.test(before(text, tokens[0].start));
    const isName =
      honorific ||
      (multi && SURNAMES.has(norm(words[words.length - 1]))) ||
      (multi && !thing && nameGender(words[0]) !== null) ||
      (multi && cue);
    if (!isName) continue;

    hits.push({ match: span, start: tokens[0].start, end: tokens[0].start + span.length });
  }
  return hits;
}
