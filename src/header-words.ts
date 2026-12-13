// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Reads a column header as words instead of looking it up whole: "Emp No", "Employee Code",
 * "E.Code" and "Staff #" are all <person> + <identifier word>. An alias list only knows the
 * spellings someone wrote down; every other one used to go out in clear.
 */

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
