// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Reads a column header as words instead of looking it up whole: "Emp No", "Employee Code",
 * "E.Code" and "Staff #" are all <person> + <identifier word>. An alias list only knows the
 * spellings someone wrote down; every other one used to go out in clear.
 */
import { isKnownName, isNameStopword } from "./names.js";
import { DOCUMENT_WORDS, FOLDER_WORDS } from "./plain-words.js";

/** Words that make the header an identifier when they end it */
const ID_WORDS = new Set(["no", "nos", "nr", "num", "number", "numbers", "id", "ids", "identifier", "code", "ref", "reference", "key"]);

/** Whose identifier it is, when that is a person */
const EMPLOYEE = new Set(["e", "emp", "empl", "employee", "staff", "payroll", "personnel", "badge", "worker", "associate", "crew", "contractor", "teacher", "faculty", "officer", "colleague"]);
const CUSTOMER = new Set([
  "cust", "customer", "client", "member", "membership", "lead", "student", "pupil", "learner", "roll", "enrolment", "enrollment", "admission", "subscriber", "user",
  "applicant", "candidate", "borrower", "guest", "passenger", "tenant", "resident", "beneficiary", "donor", "voter", "person", "contact", "buyer", "party", "holder", "nominee", "participant", "respondent"
]);
const ACCOUNT = new Set(["ac", "acc", "acct", "account"]);

/** Things, places and categories: their codes say nothing about who the row is about */
const THINGS = new Set([
  "txn", "trn", "transaction", "order", "invoice", "bill", "receipt", "voucher", "cheque", "check", "po", "purchase", "shipment", "tracking", "utr",
  "product", "item", "part", "material", "sku", "asset", "batch", "lot", "model", "version", "hsn", "sac", "color", "colour", "size",
  "state", "country", "region", "zone", "area", "city", "currency", "language", "time", "branch", "store", "shop", "warehouse", "plant", "site", "bank",
  "dept", "department", "division", "team", "unit", "section", "project", "cost", "centre", "center", "gl", "ledger", "tax", "grade", "class", "course", "subject", "room", "ward", "floor", "bed", "seat",
  "s", "sr", "sl", "serial", "row", "line", "page", "sheet", "record", "seq", "sequence", "week", "month", "year", "quarter", "day",
  "status", "error", "reason", "type", "category", "event", "campaign", "promo", "coupon", "discount", "question", "chapter", "channel", "session", "request", "ticket", "job", "task", "api"
]);

const HEALTH_WORDS = new Set(["diagnosis", "disease", "illness", "ailment", "symptom", "symptoms", "medication", "allergy", "allergies"]);
const PAY_WORDS = new Set(["salary", "pay", "wage", "wages", "ctc", "stipend", "remuneration", "earnings", "bonus"]);
/** "Pay Mode", "Salary Date": about the payment, not how much */
const PAY_OTHER = new Set(["mode", "date", "day", "status", "type", "method", "grade", "band", "cycle", "frequency", "period", "month", "year", "currency", "to", "by", "slip", "group", "scale", "link", "terms"]);

/** Lower-case words of a header: "D.O.B" -> dob, "A/C No." -> ac no, "Res. Address" -> res address, "Staff #" -> staff no */
export function headerWords(header: string): string[] {
  const words = header
    .slice(0, 200) // a real column name is short; a pasted blob must not cost more
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z])(?=[A-Z][a-z])/g, "$1 ")
    .toLowerCase()
    .replace(/['’]s\b/g, "")
    .replace(/#/g, " no ")
    .replace(/\ba\s*\/\s*c\b/g, "ac")
    .replace(/\b(?:[a-z]\.){2,}[a-z]?(?![a-z])|\b(?:[a-z]\.)+[a-z]\b(?![a-z])/g, (m) => m.replace(/\./g, ""))
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .flatMap(unglue);
  // "D O B" is one word spelled out
  return words.length >= 3 && words.every((w) => w.length === 1) ? [words.join("")] : words;
}

/** "EMPCODE", "custno" -> emp code, cust no: only when the first half is a person or account word */
function unglue(word: string): string[] {
  const m = /^(.{3,}?)(no|num|number|id|code)$/.exec(word);
  return m && (EMPLOYEE.has(m[1]) || CUSTOMER.has(m[1]) || ACCOUNT.has(m[1])) ? [m[1], m[2]] : [word];
}

/** What a field holds. With the sets above, the words a question or a script names its fields by */
const FIELD_NOUNS = new Set(
  ("name names fullname firstname lastname surname email emails mail phone phones mobile cell telephone tel fax address addresses street landmark country postcode pincode zip date dates dob age gender sex " +
    "contact contacts amount amounts amt total totals sum average avg balance price fee fees paid due pending value qty quantity percent percentage share rate score rank description notes note remarks remark comment comments " +
    "title role designation manager owner guardian guarantor landlord patient employer occupation username login url link website nationality relationship count counts start end from until expiry url").split(" ")
);
const isFieldNoun = (w: string) => FIELD_NOUNS.has(w) || ID_WORDS.has(w) || EMPLOYEE.has(w) || CUSTOMER.has(w) || ACCOUNT.has(w) || THINGS.has(w) || HEALTH_WORDS.has(w) || PAY_WORDS.has(w);
/** Words beside them: which one, how many, in what state */
const FIELD_OTHERS = new Set(
  ("largest smallest highest lowest biggest most least max min best worst top gross days hours minutes weeks months years late early absent present outstanding opening closing arrival departure visit booking " +
    "adm fully partly returning repeat active inactive left right home work office full middle given permanent main primary alternate emergency is has was by in of to per and or not on at for with").split(" ")
);
/** "YYYY-MM-DD", "DD/MM/YYYY", "HH:MM:SS", "MMM" */
const DATE_PATTERN = /^(?:Y{2,4}|M{1,4}|D{1,4}|H{1,2}|S{1,3})(?:[-/:. T]{1,2}(?:Y{2,4}|M{1,4}|D{1,4}|H{1,2}|S{1,3})){0,6}$/;
const JOINED = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$|^[a-z]+(?:[A-Z][a-z0-9]+)+$/;

const asked = new Set<string>();
/** A word the rules file says to hide: hidden, also when it reads like a field's name */
export function noteHidden(term: string): void {
  if (asked.size > 20_000) asked.clear();
  asked.add(term.trim().toLowerCase());
}

/**
 * The name of a field, not what is in it: "largest_claim_contact", "managerEmail", "YYYY-MM-DD", a heading line
 * ("Adm No,Pupil,Phone"). A model asked for personal data takes such words for it, and an app that asks for JSON
 * with those keys then gets an answer with somebody's name as the key. Every part has to be an ordinary word, by the
 * lists or because `text` uses it in lower case by itself: "asha_phone" or "rahul_99" may be a person, and stays hidden.
 */
export function isFieldName(value: string, text = "", found: ReadonlySet<string> = new Set()): boolean {
  const v = value.trim().replace(/^["'`]+|["'`:]+$/g, "");
  if (!v || v.length > 300 || /@|\d{5}/.test(v)) return false;
  if (DATE_PATTERN.test(v) || DATE_PATTERN.test(v.toUpperCase())) return v.length >= 2 && !/^(?:my|sd|dd|md)$/i.test(v);
  const pieces = v.split(/[,;|\t]/).map((p) => p.trim()).filter(Boolean);
  const ordinary = (w: string) =>
    isFieldNoun(w) || FIELD_OTHERS.has(w) || isNameStopword(w) ||
    (!isKnownName(w) && (/^(?:\d{1,2}|(?:19|20)\d\d)$/.test(w) || DOCUMENT_WORDS.has(w) || FOLDER_WORDS.has(w) || (!found.has(w) && /^\p{Ll}{3,}$/u.test(w) && new RegExp(`(?<![\\p{L}\\p{N}@._/\\\\-])${w}(?![\\p{L}\\p{N}@_/\\\\-])`, "u").test(text))));
  return pieces.length > 0 && pieces.every((p) => {
    const ws = headerWords(p);
    if (!ws.length || ws.length > 8 || !ws.every(ordinary) || !(JOINED.test(p) || ws.some(isFieldNoun))) return false;
    // words with spaces say less than a joined name: each must be a field's, or they stand in a list of headings
    return JOINED.test(p) || pieces.length >= 3 || (/^\p{Ll}/u.test(p) && isFieldNoun(ws[ws.length - 1]));
  });
}
/** Learned from a model before it was told apart, and not asked for in the rules file */
export const isLearnedFieldName = (v: string): boolean => v.length <= 80 && !/\s/.test(v) && (JOINED.test(v) || DATE_PATTERN.test(v)) && !asked.has(v.toLowerCase()) && isFieldName(v);

export interface HeaderReading {
  /** the type the words name, when they name one */
  concept?: "EmployeeId" | "CustomerId" | "BankAccount" | "Salary" | "StreetAddress" | "Diagnosis";
  /** an identifier of something the words don't settle ("Loan No", "Case ID", "Folio Ref") */
  openId?: boolean;
  /** only "ID" or "Ref No": an identifier of the row itself */
  bareId?: boolean;
  /** the name of a thing ("Product Name"), not of a person */
  thingName?: boolean;
}

export function readHeader(header: string): HeaderReading {
  const words = headerWords(header);
  const subject = [...words];
  while (subject.length && ID_WORDS.has(subject[subject.length - 1])) subject.pop();
  if (subject.length < words.length) {
    // the word next to "No"/"ID" decides: "Customer Order No" is an order's, "Order Customer ID" a customer's
    const last = subject[subject.length - 1];
    if (!last) return { bareId: true };
    if (EMPLOYEE.has(last)) return { concept: "EmployeeId" };
    if (CUSTOMER.has(last)) return { concept: "CustomerId" };
    if (ACCOUNT.has(last)) return { concept: "BankAccount" };
    return THINGS.has(last) ? {} : { openId: true };
  }
  if (words.length > 1 && words[words.length - 1] === "name" && (THINGS.has(words[words.length - 2]) || /^(file|folder|document|host|domain|server|device|table|column)$/.test(words[words.length - 2]))) return { thingName: true };
  // "LOANNO": written as one word; the values have to look like codes before it counts (context.ts)
  const glued = words.length === 1 && /^(.{3,}?)(?:no|num|id|code)$/.exec(words[0]);
  if (glued && !THINGS.has(glued[1])) return { openId: true };
  if (words.some((w) => HEALTH_WORDS.has(w)) && !words.includes("date")) return { concept: "Diagnosis" };
  if (words.some((w) => PAY_WORDS.has(w)) && !words.some((w) => PAY_OTHER.has(w))) return { concept: "Salary" };
  if (words.length > 1 && /^addr(?:ess)?$/.test(words[words.length - 1]) && !/^(?:ip|mac|email|mail|web|site|wallet|memory|network|host|url)$/.test(words[words.length - 2])) return { concept: "StreetAddress" };
  return {};
}
