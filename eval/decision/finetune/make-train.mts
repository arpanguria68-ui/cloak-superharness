// Builds the fine-tuning set for the decision model: npx tsx eval/decision/finetune/make-train.mts
// New sentence patterns and new words. Any word used in the test sets (dev, heldout, cases, holdout)
// is dropped, so the scores on those sets stay honest. Everyone and everything personal is made up.
// Writes train.jsonl / val.jsonl: chat examples in Swaparang's exact prompt layout, answer = one letter.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const { candidateSpans, KIND_QUESTION, KIND_OPTIONS } = await import(new URL("../../../src/decision.ts", import.meta.url).href);

const here = path.dirname(fileURLToPath(import.meta.url));
const testDir = path.join(here, "..");
const testCases = ["dev", "heldout", "cases", "holdout"].flatMap((s) => JSON.parse(fs.readFileSync(path.join(testDir, `${s}.json`), "utf8")).cases);
const banned = new Set(testCases.flatMap((c: any) => [c.span.toLowerCase(), ...c.span.toLowerCase().split(/\s+/)]));
const bannedTexts = new Set(testCases.map((c: any) => c.text));

let seed = 777;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)];
// a whole test word is banned; so is any part of a test person's name ("Bank" or "West" alone are fine)
const nameParts = new Set(testCases.filter((c: any) => c.label === "PERSON").flatMap((c: any) => c.span.toLowerCase().split(/\s+/)));
const clean = (a: string[]) => a.filter((w) => !banned.has(w.toLowerCase()) && !w.toLowerCase().split(/\s+/).some((p) => nameParts.has(p)));

// the question Swaparang asks (the "name" wording that tested best on Gemma 4 E2B)
const LETTER_RULE = "Reply with the letter of exactly one option and nothing else.";
const SYSTEM = "You make one decision. " + LETTER_RULE;
const Q = (s: string) => `In this message, is "${s}" a person's name or nickname, or a personal detail about someone (their home address or area, an ID or account number, a phone, email or handle, or the employer, bank, school or clinic they use)?`;
const OPTS = [
  "no: an ordinary word or verb, a month, a language, a product, app or software, a brand or company mentioned in general, a public city or place mentioned as a place, a famous or public figure, or a job title",
  "yes: a person's name (even a lone first name, surname or nickname, in any case), a home address or home area, an ID, account or reference number, a phone, email or handle, or the employer, bank, school or clinic of a particular person"
];
const KIND_LABELS = ["ADDRESS", "PERSON", "ORG", "ID", "CONTACT"];
const LETTERS = "ABCDEFGHIJ";
const prompt = (state: string, question: string, options: string[]) =>
  `Options:\n${options.map((o, i) => `${LETTERS[i]}) ${o}`).join("\n")}\n\nState:\n<<<\n${state}\n>>>\n\nQuestion: ${question}\nAnswer with one option letter:`;

const NAMES = clean(["rohan", "Ananya", "Vikrant Sood", "neha", "Takeshi", "Aisha Bello", "guddu", "Mihail", "Saoirse", "Kwame Asante", "devika", "Ingrid",
  "Rakesh Jha", "Chloé", "Yusuf", "Lalitha Menon", "monu", "Sunita", "Hiroshi Sato", "Precious", "Bhavesh", "Anaïs", "Kofi", "Shreya Joshi",
  "pappu", "Malini", "Gaurav Saxena", "Annika", "Tariq", "Deepa", "Olumide", "Mrinal", "Esperanza", "Jaswinder", "Yuki", "Swati Kulkarni",
  "tinku", "Hamid", "Leela", "Ravindra Shetty", "Marisol", "Chinedu", "Pallavi", "Amara", "Kunal", "Ewa Nowak", "Sibusiso", "Radhika",
  "Vihaan", "Tomasz", "Keerthi", "Nandini Reddy", "sonu", "Ifeoma", "Akira", "Manpreet", "Bongani", "Lucía", "Abhishek", "Hyun-woo",
  "Parvati", "Ole", "Rukhsana", "Sanjay Bhat", "dolly", "Zainab", "Prakash", "Mei", "Ruchi", "Femi", "Ishaan", "Gulnaz"]);
const WORDNAMES = clean(["Daisy", "Robin", "Ivy", "Hunter", "Pat", "Rocky", "Lily", "Max", "Destiny", "Chance", "Misty", "Iris"]);
const SURNAMES = clean(["Bhattacharya", "Adeyemi", "Raghavan", "D'Souza", "Mukherjee", "Tanaka", "Sandhu", "Kapoor", "Nasser", "Johansson", "Nair", "Boateng", "Wadia", "Hegde"]);
const ORGS = clean(["Silverline Pathology", "Little Flowers School", "Federal Bank", "Harbor Freight Movers", "Lotus Eye Hospital", "Keystone Properties",
  "Canara Bank", "Smile Studio Dental", "Quantum Ledger Services", "Holy Cross High School", "IndusInd Bank", "Riverside Medical Centre",
  "Bluebell Montessori", "Sahyadri Co-operative Bank", "Cedar Physiotherapy", "Pinnacle Staffing"]);
const AREAS = clean(["Viman Nagar", "Bandra West", "Whitefield", "Kharadi", "Dwarka", "Anna Nagar", "Madhapur", "Rajouri Garden", "Baner Road", "HSR Layout",
  "Magarpatta", "Thane West", "Sector 62", "Banjara Hills", "Model Town", "Pimple Saudagar"]);
const SOCIETIES = clean(["Kanchan Towers", "Gulmohar Park", "Ivory Heights", "Ashoka Enclave", "Rosewood Villas", "Shree Ganesh CHS", "Emerald Isle", "Nilgiri Apartments"]);
const CODES = clean(["SR-449120", "CN77812", "APP-30455", "ORD-91827", "BK-660231", "UHID-55871", "EMP-40917", "PAN-ABQPK", "VEH-22018", "GRV-81723", "LIC-773019", "TXN-509981"]);
const CONTACTS = clean(["@anu.paints", "@rk_travels", "deepa.nair84@mailbox.test", "+91 98220 41736", "@chef_vikram", "k.mehta@corpmail.test", "98451 22093",
  "@lazy_coder", "tara_reads", "@bhavna.fit", "sid.jain@post.test", "+44 7700 900461"]);
const PRODUCTS = clean(["Outlook", "Confluence", "Kibana", "Ansible", "Canva", "Busy Accounting", "QuickBooks", "Oracle", "MySQL", "MongoDB", "numpy", "Git",
  "OneDrive", "Teams", "Looker", "HubSpot", "Trello", "Airtable", "Signal", "Jenkins", "Zoom", "Google Sheets"]);
const BRANDS = clean(["HCL", "Mahindra", "Adani", "Nykaa", "Ola", "Byju's", "Kotak Mahindra", "Bajaj Finance", "Myntra", "Dunzo", "Tech Mahindra", "Hero MotoCorp", "Asian Paints"]);
const FAMOUS = clean(["Indira Gandhi", "Jeff Bezos", "Lionel Messi", "Priyanka Chopra", "Rahul Dravid", "Kiran Mazumdar-Shaw", "Roger Federer", "Oprah Winfrey",
  "Lata Mangeshkar", "Arvind Kejriwal", "Angela Merkel", "MS Dhoni", "Azim Premji", "Malala Yousafzai", "Rajinikanth", "Kalpana Chawla"]);
const PLACES = clean(["Qutub Minar", "India Gate", "Juhu Beach", "Bengaluru airport", "Mahabaleshwar", "Manali", "Kerala", "Udaipur", "Varanasi", "Coorg",
  "Golden Temple", "Victoria Memorial", "Leh", "Pondicherry", "Kolkata", "Chennai", "Nashik"]);
const TITLES = clean(["Operations Manager", "Credit Analyst", "CTO", "Product Owner", "Plant Head", "Zonal Manager", "Recruiter", "Data Protection Officer", "Cashier", "Principal"]);
const ORDINARY: [string, string][] = ([
  ["Can you robin-hood some budget for the training?", "robin"], ["The ivy on the wall needs trimming before the inspection.", "ivy"],
  ["Max out the cache size and rerun the test.", "Max"], ["There is a fair chance the vendor will be late.", "chance"],
  ["It was misty on the highway, so the truck is delayed.", "misty"], ["Pat the dough flat and bake it for ten minutes.", "Pat"],
  ["Our hunter-gatherer offsite theme was a hit.", "hunter"], ["Put a lily on each table for the launch.", "lily"],
  ["Translate the notice into Kannada and Bengali.", "Kannada"], ["Draft the circular in Gujarati as well.", "Gujarati"],
  ["The audit window opens in September.", "September"], ["Close the books by the end of January.", "January"],
  ["Explain the Narasimham committee report in brief.", "Narasimham committee"], ["What does the Income Tax Act say about gifts?", "Income Tax Act"],
  ["Use the Falcon theme for the intranet page.", "Falcon"], ["Ship the Nova dashboard by next sprint.", "Nova"],
  ["Plan the Holi celebration for the floor.", "Holi"], ["File the TDS return this week.", "TDS"], ["Add an Odia translation to the form.", "Odia"],
  ["Rocky roads slowed the delivery van.", "Rocky"], ["What is our destiny if sales stay flat?", "destiny"], ["The iris scanner at the gate is broken.", "iris"],
  ["Mark down the old stock by twenty percent.", "Mark"], ["Grace period for the payment ends Monday.", "Grace"]
] as [string, string][]).filter(([, s]) => !banned.has(s.toLowerCase()));

type Ex = { text: string; span: string; personal: boolean; label: string };
const ex: Ex[] = [];
const add = (text: string, span: string, personal: boolean, label = "") => { if (!bannedTexts.has(text)) ex.push({ text, span, personal, label }); };
const fill = (templates: string[], pool: string[], times: number, personal: boolean, label: string, key = "{x}") => {
  for (let i = 0; i < times; i++) { const v = pick(pool); add(pick(templates).replace(key, v), v, personal, label); }
};

fill(["hey can u ask {x} to share the otp screenshot", "{x} wants the EMI date moved to the 10th.", "Draft an apology to {x} for the delayed delivery.",
  "Is {x} on leave tomorrow? Need the stock report.", "Add {x} as nominee on the fixed deposit.", "{x} ka payment pending hai, reminder bhejo",
  "Book a demo for {x} and her manager.", "Please share the salary certificate with {x}.", "Got a call from {x} about the broken geyser.",
  "Summarise my chat with {x} from yesterday.", "Cc {x} on the vendor onboarding thread.", "Why was {x}'s claim rejected?",
  "Wish {x} on the work anniversary.", "{x} and I need a room for 2 hours tomorrow.", "Collect the cheque from {x} on Saturday."], NAMES, 420, true, "PERSON");
fill(["Write to Shri {x} about the pending dues.", "Prof. {x} asked for the revised syllabus.", "Mr {x}'s pension papers are incomplete.",
  "Dr {x} will see the patient at 5.", "Mrs. {x} wants a duplicate passbook."], SURNAMES, 70, true, "PERSON");
fill(["{x} from the warehouse confirmed the count.", "Forward the lab report to {x} today.", "Did {x} send the KYC selfie?", "{x} needs a gate pass for Monday."],
  WORDNAMES, 50, true, "PERSON");
fill(["He is employed with {x} and wants a salary advance.", "Her kids study at {x}, fees are overdue.", "My mother is treated at {x} for her knee.",
  "He has a savings account with {x} that got frozen.", "She just joined {x} as an intern, send her the NDA."], ORGS, 300, true, "ORG");
fill(["She stays in {x} with her parents, update the address.", "He shifted to {x}, send the courier there.", "My cousin's flat in {x} needs a plumber.",
  "Their home address is {x}, near the temple.", "The customer resides at {x} and wants doorstep service."], [...AREAS, ...SOCIETIES], 300, true, "ADDRESS");
fill(["Service request {x} is still open, chase it.", "Check the status of {x} for the caller.", "Refund for {x} has not reached the customer.",
  "Escalate {x}, the customer is angry.", "Attach {x} to the warranty claim."], CODES, 200, true, "ID");
fill(["DM {x} about the cake order.", "Send the brochure to {x}.", "Call {x} after 6 pm about the plot.", "WhatsApp {x} the meeting link.", "Reply to {x} with the invoice."],
  CONTACTS, 200, true, "CONTACT");
fill(["Migrate the reports from {x} by Friday.", "Our {x} workspace is full, clean it up.", "How do I write a macro in {x}?", "Is {x} down for everyone?",
  "Compare {x} with its open-source rivals."], PRODUCTS, 400, false);
fill(["{x} announced a buyback, explain it simply.", "What is the market share of {x}?", "Draft a tweet about the {x} festive sale.", "Is {x} hiring freshers this year?"],
  BRANDS, 200, false);
fill(["Write a poem inspired by {x}.", "List three quotes by {x}.", "When did {x} receive the Bharat Ratna or similar honours?", "Make a quiz about {x} for the kids."],
  FAMOUS, 200, false);
fill(["Find flights to {x} for the sales meet.", "Suggest hotels near {x} for 20 people.", "What's the weather in {x} this weekend?", "Write a travel blog intro about {x}."],
  PLACES, 200, false);
fill(["The {x} wants the numbers by noon.", "Post an opening for a {x} on LinkedIn.", "What does a {x} do day to day?", "Our {x} resigned, plan the handover."],
  TITLES, 200, false);
for (const [t, s] of ORDINARY) for (let i = 0; i < 3; i++) add(t, s, false);

// realistic "no" examples: the other words Swaparang would ask about in the same messages
const extra: Ex[] = [];
for (const e of ex.filter((e) => e.personal)) {
  const others = candidateSpans(e.text).filter((c: string) => c !== e.span && !e.span.includes(c) && !c.includes(e.span) && !banned.has(c.toLowerCase()));
  if (others.length) extra.push({ text: e.text, span: pick(others), personal: false, label: "" });
}
ex.push(...extra);

// dedupe, shuffle, split
const seen = new Set<string>();
const all = ex.filter((e) => !seen.has(e.text + "\u0000" + e.span) && seen.add(e.text + "\u0000" + e.span));
for (let i = all.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [all[i], all[j]] = [all[j], all[i]]; }

const chat = (user: string, answer: string) => JSON.stringify({ messages: [{ role: "system", content: SYSTEM }, { role: "user", content: user }, { role: "assistant", content: answer }] });
const rows = (list: Ex[]) => list.flatMap((e) => {
  const out = [chat(prompt(e.text, Q(e.span), OPTS), e.personal ? "B" : "A")];
  if (e.personal) out.push(chat(prompt(e.text, KIND_QUESTION(e.span), KIND_OPTIONS), LETTERS[KIND_LABELS.indexOf(e.label)]));
  return out;
});
const nVal = Math.round(all.length * 0.08);
fs.writeFileSync(path.join(here, "train.jsonl"), rows(all.slice(nVal)).join("\n") + "\n");
fs.writeFileSync(path.join(here, "val.jsonl"), rows(all.slice(0, nVal)).join("\n") + "\n");
const p = all.filter((e) => e.personal).length;
console.log(`${all.length} words (${p} personal, ${all.length - p} not) -> train ${rows(all.slice(nVal)).length} rows, val ${rows(all.slice(0, nVal)).length} rows`);
console.log("kinds:", KIND_LABELS.map((k) => `${k} ${all.filter((e) => e.label === k).length}`).join(", "));
