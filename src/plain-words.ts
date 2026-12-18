// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Which words name somebody when a text doesn't write a full name, and which never do.
 *
 * A first name alone ("Dear Arpan", "Prepared by Yuvika", "Dec 12, 2026 · Ishani") is on no list often
 * enough that its place has to say it: a greeting, a sign-off, a byline. The other way round, a "Client"
 * column that says "The seller" names nobody. Neither depends on the kind of file: prompts, PDFs, text
 * files and the cells of a sheet all come through here.
 */
import { detectPersonNames, isKnownName, isNameStopword, type NameHit } from "./names.js";

const words = (s: string) => new Set(s.trim().split(/\s+/));

/** Words of program folders and scripts. A folder made only of these names no person, client or project. */
export const FOLDER_WORDS = words(
  "app apps application applications archive archives asset assets backup backups bin binaries build builds cache check clean cli client code common config configs convert core create " +
    "dashboard data database db debug default dependencies deps desktop dev diag dist doc docs download downloads env envs eval example examples excel export exports external file files fix " +
    "folder frontend backend generate git github helper helpers home image images imports import include input inputs inspect install js json kernel lib libs linux load local log logs main " +
    "make media misc model models module modules new node npm old open output outputs package packages parse plugin plugins primary private process processing profile program programs " +
    "project projects public py python python3 read release report reports repo repos resources run runner runtime runtimes sample samples script scripts secondary server service session sessions " +
    "setup sheet sheets shared site source sources sql src start static stats system temp template templates test tests tmp tool tools update upload uploads user users util utils validate venv " +
    "verify version view web windows work workbook workspace workspaces write x64 x86 xlsx"
);

/** What documents, their parts and their states are called */
export const DOCUMENT_WORDS = words(
  "abstract action actions addendum agenda agreement analysis annex annexure answer answers appendix article attachment audit bill book bulletin brief briefing brochure budget calendar catalog catalogue certificate " +
    "changes chapter charter checklist circular contents contract contracts copy cover deck description design details diagram directory document documents draft edition essay estimate exam exercise exercises " +
    "exhibit faq feedback final findings flyer form forms glossary guide guideline guidelines handbook handout highlights history index info information instructions intro introduction inventory invoice " +
    "invoices issue issues itinerary journal kickoff launch leaflet lesson lessons letter list lists manual map memo memorandum menu method methods milestone minutes newsletter note notebook notes notice outline overview " +
    "page pages paper part pitch plan planning plans playbook policies policy poster presentation press price pricing procedure procedures progress proposal question questions quiz quotation quote receipt " +
    "record records reference register reminder request requirements research results resume review reviews revised revision roadmap rules runbook sales schedule scope section sheet showcase slides spec " +
    "specification specifications standard standards statement statements status strategy study submission summary survey syllabus table tables task tasks terms thesis timeline timetable title topic topics " +
    "training tutorial tutorials updates whitepaper workflow workshop worksheet " +
    "confidential internal external restricted classified unclassified published unpublished approved signed unsigned pending latest current previous updated original archived expired live beta alpha stable " +
    "daily weekly fortnightly monthly quarterly yearly annual annually interim first second third fourth fifth last next quarter week month year day morning afternoon evening night noon midnight holiday " +
    "online offline remote onsite hybrid free paid demo trial everyone everybody world hiring recruiter editor author reader readers friend friends colleague colleagues folks guys ladies gentlemen valued esteemed respected " +
    "department finance legal compliance marketing operations security engineering procurement accounts accounting payroll administration management leadership board committee audit risk treasury logistics facilities " +
    "computer software technology platform default design accident hand email phone post mail fax courier car train bus road air sea law"
);

/** Parties and roles: who somebody is in a deal, never what they are called */
const ROLES = words(
  "buyer seller purchaser vendor supplier client customer consumer company firm business organisation organization employer employee staff worker parent subsidiary affiliate group entity issuer holder landlord tenant " +
    "lessor lessee licensor licensee franchisor franchisee borrower lender debtor creditor guarantor applicant nominee beneficiary insured insurer policyholder claimant plaintiff defendant petitioner respondent appellant " +
    "complainant contractor subcontractor consultant adviser advisor auditor accountant lawyer solicitor owner co-owner partner shareholder stakeholder investor acquirer bidder counterparty party parties manufacturer " +
    "distributor dealer reseller retailer wholesaler importer exporter agent broker trustee executor donor recipient sender user member patient student teacher manager director officer agency authority regulator " +
    "bank university school hospital government department team management board individual person people self spouse guardian witness director driver passenger guest host operator carrier shipper consignee consignor " +
    "buyers sellers vendors suppliers clients customers companies firms businesses employees partners shareholders investors contractors consultants agents brokers members users owners tenants"
);
/** Words that go with a role and turn it into nobody's name: "the parent company", "our largest customer" */
const WITH_ROLE = words(
  "the a an our your their his her its my this that each any all every other same such both either neither no target holding third first second new old current former existing previous next joint several " +
    "internal external main primary secondary local foreign various multiple different selected preferred potential prospective largest smallest of and or to by for with in on as be"
);
const ROLE_AFTER_THE = words("target parent holding group other same above below");
const PLACEHOLDER =
  /^(?:various|several|multiple|many|mixed|self|none|nil|nobody|no one|anyone|everyone|unknown|unnamed|unassigned|unspecified|anonymous|anonymised|anonymized|redacted|confidential|withheld|hidden|pending|vacant|open|other|others|n\/?a|tb[acd]|to be (?:decided|confirmed|announced|determined|agreed|advised|appointed)|not (?:applicable|available|known|specified|provided|disclosed|assigned|stated)|(?:same )?as above|same|ditto|see (?:above|below|notes?)|blank|total|subtotal|grand total|all)\.?$/i;

const NAMING = new Set(["PersonName", "CompanyName", "SupplierName"]);

/** "The seller", "Our parent company", "Various", "To be decided": a cell that names nobody */
export function namesNobody(value: string, concept = "PersonName"): boolean {
  const v = value.trim();
  if (!NAMING.has(concept) || v.length > 60 || !/\p{L}/u.test(v)) return false;
  if (PLACEHOLDER.test(v)) return true;
  const parts = v.toLowerCase().replace(/[’']s\b/g, "").split(/[^\p{L}-]+/u).filter(Boolean);
  if (!parts.length || parts.length > 6 || /\d/.test(v)) return false;
  const the = /^(?:the|our|their|your|its)$/.test(parts[0]);
  if (!parts.every((w) => ROLES.has(w) || WITH_ROLE.has(w) || (the && ROLE_AFTER_THE.has(w)))) return false;
  // two capitals without an article may be a brand made of plain words ("Partners Group", "First Bank")
  if (!the && parts.length > 1 && v.split(/\s+/).every((w) => /^\p{Lu}/u.test(w))) return false;
  return parts.some((w) => ROLES.has(w) || (the && ROLE_AFTER_THE.has(w)));
}

/** First names that are also everyday words: in lower case ("mark the box") they are the word */
const ALSO_WORDS = words(
  "mark will grace hope joy rose may art bill frank grant jack pat ray rob sue chase drew dawn faith gene guy lance miles nick penny pearl ruby sandy summer autumn victor amber ivy olive iris lily daisy heather " +
    "holly robin dean earl duke king major young long gold cliff dale glen jean josh max norm rich rusty sky star storm stone wade ward reed page taylor carter hunter mason cook baker baby honey angel " +
    "noble earnest christian melody harmony charity patience prudence destiny trinity crystal jade opal ginger basil clay colt dash flint forest river rain archer bishop chance chip gay peg tab tad"
);
export const isPlainWordUse = (real: string, written: string): boolean => /^\p{Ll}/u.test(written) && /^\p{Lu}/u.test(real) && ALSO_WORDS.has(real.toLowerCase());

/** Endings of things and doings, not of first names: "Testing", "Migration", "Payment" */
const THING_ENDING = /(?:ing|tion|sion|ment|ness|ility|ality|ivity|ware|ology|graphy|ship|ance|ence|able|ible|ical|ised|ized|ated)$/i;

const ONE = String.raw`\p{Lu}\p{Ll}[\p{Ll}\p{M}]*(?:['’-]\p{Lu}?\p{Ll}+)?`;
const NAME = String.raw`${ONE}(?:[ \t]{1,8}(?:\p{Lu}\.[ \t]{1,8})?${ONE}){0,2}`;
const MONTH = String.raw`(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?`;
const DATE = new RegExp(
  String.raw`^(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*,?[ \t]{1,8})?(?:\d{1,2}(?:st|nd|rd|th)?[ \t-]+${MONTH}[ \t,-]*\d{2,4}|${MONTH}[ \t]{1,8}\d{1,2}(?:st|nd|rd|th)?,?[ \t]{1,8}\d{4}|${MONTH}[ \t]{1,8}\d{4}|\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4})(?:[ \t,]+\d{1,2}:\d{2}(?::\d{2})?(?:[ \t]?[ap]m)?)?$`,
  "i"
);

/** Words in front of a lone name, read in any case; the name after them must be written as one */
const DID =
  "prepared|written|authored|reviewed|approved|compiled|created|submitted|signed|presented|edited|drafted|checked|verified|posted|sent|assigned|handled|requested|reported|completed|conducted|recorded|translated|issued|received|updated|modified|raised|owned|taken|noted|witnessed";
const WHO =
  "(?:co-?)?authors?|presenters?|speakers?|reviewers?|editors?|assignees?|reporters?|interviewe[er]s?|attendees?|participants?|facilitators?|organi[sz]ers?|moderators?|translators?|signator(?:y|ies)|witness(?:es)?|approvers?|request[eo]rs?|point of contact|contact person|" +
  "(?:full|first|last|given|customer|client|patient|employee|student|applicant|candidate|contact|member|borrower|nominee|guest)[ \\t]{1,8}name";
const REGARDS = "(?:(?:best|kind|warm|warmest|many|with)[ \\t]{1,8}){0,4}(?:regards|wishes|thanks)|thanks(?:[ \\t]{1,8}(?:(?:and|&)[ \\t]{1,8}regards|again|a lot))?|thank you|sincerely|cheers|cordially|respectfully|yours(?:[ \\t]{1,8}(?:truly|sincerely|faithfully))?";
/** Who a prompt says hello to */
const ASSISTANTS = words("claude chatgpt gemini copilot siri alexa cortana bard grok llama mistral deepseek qwen perplexity assistant bot swaparang");
const CLAUSE_END = /^(?:['’]s)?[ \t]{0,8}(?:$|[\r\n,.;:!?|·•)\]—–&]|-[ \t]|(?:and|on|at|for|from)\b)/;
const LINE_END = /^[ \t]{0,8}(?:$|[\r\n,|·•])/;
// gaps are counted, never open-ended: a page of tabs must not be read over and over
const CUES: Array<{ before: RegExp; after: RegExp; list?: boolean }> = [
  { before: /(?:^|[\n>"“])[ \t]{0,40}(?:dear|hi|hello|hey|namaste|good (?:morning|afternoon|evening)),?[ \t]{1,8}/gi, after: /^[ \t]{0,8}(?:$|[\r\n,!.:—–-])/ },
  { before: new RegExp(`\\b(?:${DID})[ \\t]{1,8}(?:by|to)[ \\t]{0,8}:?[ \\t]{0,8}`, "gi"), after: CLAUSE_END, list: true },
  { before: /(?:^|\n)[ \t]{0,40}(?:by|—|–)[ \t]{1,8}/gi, after: LINE_END },
  { before: new RegExp(`(?:^|[\\n|·•;,(])[ \\t*_]{0,8}(?:${WHO})[ \\t*_]{0,8}[:=][ \\t*_]{0,8}`, "gi"), after: /^/, list: true },
  { before: new RegExp(`(?:^|\\n)[ \\t]{0,40}(?:${REGARDS})[ \\t]{0,8}[,.!-]?[ \\t]{0,8}\\r?\\n(?:[ \\t]{0,8}\\r?\\n){0,2}[ \\t]{0,8}`, "gi"), after: LINE_END }
];
const NAME_HERE = new RegExp(NAME, "uy");
const WHOLE_NAME = new RegExp(`^${NAME}$`, "u");
const AND = /[ \t]{0,8}(?:,|&|\band\b)[ \t]{0,8}/y;

/**
 * Names that only their place in the text gives away, for the rules that need a full or a listed name to
 * go by. A word is left alone when it is a role, a document word, a thing by its ending, or written in
 * lower case elsewhere in the same text.
 */
export function detectLoneNames(text: string): NameHit[] {
  if (!/\p{Lu}\p{Ll}/u.test(text)) return [];
  const hits = new Map<number, NameHit>();
  let lower: Set<string> | undefined;
  const ordinary = (w: string) => {
    const k = w.toLowerCase();
    if (isNameStopword(w) || ROLES.has(k) || DOCUMENT_WORDS.has(k) || FOLDER_WORDS.has(k) || WITH_ROLE.has(k)) return true;
    if (isKnownName(w)) return false;
    lower ??= new Set(text.match(/(?<![\p{L}\p{N}@._/\\-])\p{Ll}{3,}(?![\p{L}\p{N}@_/\\])/gu) ?? []);
    return THING_ENDING.test(k) || lower.has(k);
  };
  const add = (name: string, start: number) => {
    if (!name.split(/[ \t]+/).some((w) => ordinary(w.replace(/['’]s$/, "")))) hits.set(start, { match: name, start, end: start + name.length });
  };
  for (const cue of CUES) {
    for (const m of text.matchAll(cue.before)) {
      for (let at = m.index + m[0].length; ; ) {
        NAME_HERE.lastIndex = at;
        const name = NAME_HERE.exec(text)?.[0].replace(/['’]s$/, "");
        if (!name) break;
        const end = at + name.length;
        if (cue.after.test(text.slice(end, end + 12)) && !(cue === CUES[0] && ASSISTANTS.has(name.toLowerCase()))) add(name, at);
        AND.lastIndex = end;
        if (!cue.list || !AND.test(text)) break;
        at = AND.lastIndex;
      }
    }
  }

  // a date and a name on a line of their own: "Dec 12, 2026 · Arpan", "Ishani | 14 March 2026"
  if (/\d{2}/.test(text)) {
    const beside: Array<{ value: string; start: number }> = [];
    for (const line of text.matchAll(/^(?![ \t]*\|)[^\n]{8,120}$/gm)) {
      if (!/[·•|—–]|[ \t]-[ \t]/.test(line[0])) continue;
      const parts: Array<{ value: string; start: number }> = [];
      for (const p of line[0].matchAll(/(?:(?![ \t]-[ \t])[^·•|—–\r])+/g)) {
        const value = p[0].replace(/^[ \t-]+/, "");
        if (value.trim()) parts.push({ value: value.trim(), start: line.index + p.index + p[0].length - value.length });
      }
      if (parts.length < 2 || parts.length > 5 || !parts.some((p) => DATE.test(p.value))) continue;
      beside.push(...parts.filter((p) => WHOLE_NAME.test(p.value)));
    }
    // many such lines are a timeline ("12 Dec 2026 – Rollout"): there only names we know, or that come back, count
    for (const b of beside) if (beside.length <= 2 || b.value.split(/\s+/).some(isKnownName) || beside.filter((x) => x.value === b.value).length > 1) add(b.value, b.start);
  }
  // a full name the other rules find is theirs
  const full = hits.size ? detectPersonNames(text) : [];
  return [...hits.values()].filter((h) => !full.some((f) => h.start < f.end && h.end > f.start)).sort((a, b) => a.start - b.start);
}
