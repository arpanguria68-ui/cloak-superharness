// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Somebody's health in ordinary text: conditions, medicines, allergies. "Meera was diagnosed with lupus"
 * needs the illness hidden as much as the name; "What is lupus?" is nobody's health and stays readable.
 * So a term counts only where the text is about a person: after a label ("Allergies: …"), after words said
 * of patients ("diagnosed with", "allergic to"), or in a sentence with a person in it.
 *
 * Illnesses and medicines are known by how such words are built (-itis, -oma, -cillin) and by the common
 * ones that aren't; what follows a label or "diagnosed with" needs no list at all.
 */
import { isTypeWord } from "./code-values.js";
import { isNameStopword } from "./names.js";
import { setHealthKept } from "./compliance.js";

/** Vault type. Stand-ins are codes ("TOK-HEALTH-48213") and are put only where this file finds health */
export const HEALTH = "HealthDetail";

// Built like an illness, a treatment or a medicine
const BUILT =
  "\\p{L}{3,}(?:itis|aemia|ectomy|plegia|megaly|myalgia|neuralgia|cillin|mycin|floxacin|cycline|prazole|sartan|statin|azepam|azolam|oxetine|gliptin|gliflozin|glutide|triptyline|triptan|conazole|ciclovir|tinib|ciclib|olimus)" +
  "|\\p{L}{2,}(?:carcinoma|sarcoma|lymphoma|melanoma|adenoma|myeloma|blastoma|arthrosis|sclerosis|thrombosis|stenosis|fibrosis|necrosis|cirrhosis|nephrosis|neuropathy|myopathy|retinopathy|nephropathy|cardiopathy|encephalopathy)";

const COMMON = [
  "diabet\\p{L}*(?: mellitus| insipidus)?", "pre-?diabet\\p{L}*", "cancer(?:ous)?", "tumou?rs?", "leuk(?:a)?emia", "lymphoma", "melanoma", "carcinoma", "sarcoma", "myeloma", "metastas[ei]s", "metastatic", "an(?:a)?emi[ac]",
  "thalass(?:a)?emia", "h(?:a)?emophilia\\p{L}*", "sickle[- ]cell(?: disease| an(?:a)?emia)?", "sepsis", "hyper(?:tension|tensive|thyroid\\p{L}*|lipid(?:a)?emia|cholesterol(?:a)?emia|glyc(?:a)?emia|uric(?:a)?emia)", "hypo(?:tension|thyroid\\p{L}*|glyc(?:a)?emia)",
  "thyroid (?:disease|disorder|problem|condition)s?", "asthma(?:tic)?", "copd", "emphysema", "pneumonia", "tuberculosis", "cystic fibrosis", "covid(?:-19)?", "hiv(?:/aids)?(?:[- ]positive)?", "herpes", "syphilis", "gonorrh(?:o)?ea", "chlamydia",
  "malaria", "dengue", "typhoid", "cholera", "jaundice", "hepatitis(?: [a-e]\\b)?", "cirrhosis", "fibrosis", "sclerosis", "epilep(?:sy|tic)", "seizures?(?! of)", "migraines?", "dementia", "alzheimer['’]?s?(?: disease)?", "parkinson['’]s(?: disease)?",
  "autis(?:m|tic)(?: spectrum disorder)?", "adhd", "schizophreni[ac]", "psychosis", "ptsd", "bipolar disorder", "ocd", "anorexia(?: nervosa)?", "bulimia", "suicidal(?: thoughts| ideation)?", "self-harm", "alcoholi(?:sm|c)", "(?:drug|alcohol|opioid|substance) (?:addiction|abuse|dependence)",
  "heart (?:attack|disease|failure|condition|murmur)s?", "cardiac arrest", "myocardial infarction", "coronary artery disease", "angina", "arrhythmia", "atrial fibrillation", "angioplasty", "bypass surgery", "pacemaker",
  "kidney (?:disease|failure|stones?|transplant)", "renal failure", "liver (?:disease|failure|transplant)", "dialysis", "pancreatitis", "crohn['’]?s(?: disease)?", "ulcerative colitis", "irritable bowel syndrome", "c(?:o)?eliac disease", "gallstones?", "hernia", "appendicitis", "endometriosis", "pcos", "fibroids?", "menopaus(?:e|al)",
  "pregnan(?:t|cy)", "miscarriage", "stillbirth", "infertil(?:e|ity)", "ivf", "abortion", "lupus", "psoriasis", "eczema", "vitiligo", "osteoporosis", "scoliosis", "gout", "(?:slipped|herniated|prolapsed) dis[ck]s?", "skin (?:rash(?:es)?|infection)", "(?:heat|nappy|diaper) rash(?:es)?", "food poisoning", "sciatica", "(?:viral|high|rheumatic|scarlet|yellow) fever", "sprain(?:ed)? (?:ankle|wrist|knee|back)", "(?:stomach|tooth|ear) ?aches?", "paraly(?:sis|sed|zed)", "paraplegi[ac]", "quadriplegi[ac]",
  "glaucoma", "cataracts?", "down['’]?s? syndrome", "cerebral palsy", "muscular dystrophy", "motor neurone disease", "multiple sclerosis", "chemo(?:therapy)?", "radiotherapy", "radiation therapy", "mastectomy", "hysterectomy", "organ transplant",
  "insulin", "metformin", "paracetamol", "ibuprofen", "aspirin", "warfarin", "levothyroxine", "thyroxine", "salbutamol", "atorvastatin", "lithium carbonate", "methadone", "morphine", "antidepressants?", "antipsychotics?", "antiretroviral\\p{L}*",
  "\\p{L}{3,}(?:[- ]\\p{L}{3,})? (?:syndrome|disorder|deficiency|infection|cancer|disease|allergy)",
  "मधुमेह", "डायबिटीज़?", "कैंसर", "दमा", "अस्थमा", "उच्च रक्तचाप", "हाई ब्लड प्रेशर", "टीबी", "तपेदिक", "मिर्गी", "एचआईवी", "गर्भवती", "कीमोथेरेपी", "दिल का दौरा", "अवसाद", "थायराइड"
];
// Everyday words too: health only right after words said of patients, or as somebody's own ("his stroke")
const DOUBLE = ["strokes?", "depress(?:ion|ed)", "anxiety", "panic attacks?", "insomnia", "obes(?:e|ity)", "bipolar", "concussion", "fractures?", "tb", "bp", "sugar", "thyroid", "ulcers?", "addiction", "burnout", "stress", "(?:(?:knee|hip|heart|open-heart|cardiac|back|spin(?:e|al)|brain|eye|shoulder|gall ?bladder|abdominal|cosmetic|weight-loss|jaw) )?surgery", "high blood pressure", "low blood pressure", "cholesterol", "back pain", "chest pain", "vertigo", "arthritis", "fever", "flu", "nuts?", "peanuts?", "pollen", "latex", "dust", "shellfish", "gluten", "lactose"];

/** Of those, what a row can hold without being about health ("Item: Sugar") */
const ALSO_THINGS = /^(?:strokes?|stress|sugar|bp|tb|nuts?|peanuts?|pollen|latex|dust|shellfish|gluten|lactose|thyroid|depress\p{L}*)$/iu;

/** Built like an illness, but none */
const NOT_HEALTH = /^(?:academia|bohemia|.*polis)$|^(?:british|security|software|memory|server|network|data|code|plant|crop|computer|malware|virus|file|system|this|that|the|a|an|any|some|no|such|every|each|immune|rare|common|infectious|communicable|chronic|other|same) (?:syndrome|disorder|deficiency|infection|cancer|disease|allergy)$/iu;
const LEAD = /^(?:(?:the|a|an|any|some|no|such|of|for|with|from|has|have|had|and|or|is|was|to|in|on|by|her|his|their|my|your|our|its|this|that|about|against|having|got|severe|mild|acute) )+/iu;

const EDGE_A = "(?<![\\p{L}\\p{M}\\p{N}_])";
const EDGE_Z = "(?![\\p{L}\\p{M}\\p{N}_])";
const QUALIFIER = "(?:(?:type[- ][12i]{1,2}|stage [1-4ivx]{1,3}|early[- ]stage|end[- ]stage|chronic|acute|severe|mild|gestational|juvenile|rheumatoid|breast|lung|prostate|cervical|ovarian|colon|colorectal|skin|blood|brain|liver|kidney|pancreatic|stomach|thyroid|oral|throat|bone|clinical|major|postpartum|post-?natal|bipolar|viral|bacterial) ){0,3}";
const KNOWN = new RegExp(`${EDGE_A}${QUALIFIER}(?:${COMMON.join("|")}|${BUILT})${EDGE_Z}`, "giu");
const EVERYDAY = new RegExp(`${EDGE_A}${QUALIFIER}(?:${DOUBLE.join("|")})${EDGE_Z}`, "iu");
const KNOWN_ONCE = new RegExp(KNOWN.source, "iu"); // test() on a pattern with "g" would move where the next search starts
const isKnown = (s: string) => KNOWN_ONCE.test(s);

const PERSON_NOUN = "(?:patient|employee|colleague|worker|staff member|customer|client|applicant|claimant|insured|policy ?holder|candidate|student|pupil|tenant|borrower|beneficiary|nominee|resident|man|woman|boy|girl|lady|gentleman|child|baby|infant|wife|husband|spouse|partner|son|daughter|father|mother|dad|mom|mum|brother|sister|uncle|aunt|cousin|grand(?:father|mother|son|daughter)|friend|neighbou?r|boss|manager|driver|teacher|nurse)";
/** Somebody in particular: he, she, "the patient", "my father"; not "patients" */
const SOMEBODY = new RegExp(
  `${EDGE_A}(?:he|she|him|her|his|hers|himself|herself|he['’]s|she['’]s|(?:the|this|that|our|my|your|his|her|their|an?|one|another|said|insured|\\d{1,3}[- ]year[- ]old) (?:\\p{L}+ )?${PERSON_NOUN}(?:['’]s)?|${PERSON_NOUN} ?(?:name|id|no\\.?|number)?\\s?[:=]|\\d{1,3}[- ]year[- ]old|(?:mr|mrs|ms|miss|master|shri|smt|baby of)\\.? \\p{Lu}\\p{L}+|उसे|उसको|उन्हें|मरीज़?|रोगी|मुझे|मेरे|मेरी|श्री|श्रीमती)${EDGE_Z}`,
  "iu"
);
/** A full name on no list, where the sentence says who has it: "Pranita Moretti has …", "Pranita Moretti (staff no. 22) was …"; not "South Africa has …" */
const SUBJECT = /(?<![\p{L}\p{N}])(\p{Lu}\p{Ll}+) (?:\p{Lu}\.? )?(\p{Lu}\p{Ll}+)(?: ?\([^()\n]{1,160}\),?|, ?[^,\n]{1,80},)? (?:(?:also|now|still|often) )?(?:has|had|was|is|suffers|suffered|takes|underwent|died)(?![\p{L}])/gu;
const NOT_SUBJECT = /^(?:the|new|north|south|east|west|northern|southern|eastern|western|central|united|great|saudi|sri|costa|el|puerto|sierra|burkina|hong|this|that|these|every|each|world|health|public|one|our|your|my)$/i;
const subjectIn = (s: string): boolean => [...s.matchAll(SUBJECT)].some((m) => ![m[1], m[2]].some((w) => NOT_SUBJECT.test(w) || isNameStopword(w)));

/** The writer's own: "I have …", "I was diagnosed with …", "my …"; not "I have a question about …" */
const MY_OWN = /(?<![\p{L}\p{N}])(?:i(?:['’]ve|['’]m| have| had| am| was| got| take| suffer| need)?|my|we have)(?:[ ,]+(?:also|just|been|now|recently|still|currently|had|got|have|diagnosed|with|a|an|the|on|for|taking|take|suffering|suffer|from|living|tested|positive|being|treated|allergic|to|own|old|history|of|bad|very|daily|\d+ ?(?:mg|mcg|units?)|of)){0,7}[ ,]+$/iu;

/** Said of patients. The first group needs no known word after it, only a person in the sentence */
const SAID_OPEN = "(?:diagnosed (?:as having|with)|allergic to|tested positive for|hospitali[sz]ed (?:for|with|due to)|operated (?:on )?for)";
const SAID = new RegExp(
  `${EDGE_A}(?:(${SAID_OPEN})|suffer(?:s|ed|ing)? from|treat(?:ed|ment|ing) for|therapy for|undergo(?:es|ing|ne)?|underwent|histor(?:y|ies) of|recover(?:s|ed|ing)? from|living with|lives with|medication for|(?:sick|medical) leave (?:for|due to|because of)|absent (?:due to|because of)|died of|cause of death(?: was| is)?|has had|have had|has|had|have|is|was|am|being|with|takes|taking|on) (?:(?:a|an|the|his|her|severe|mild|some|suspected|possible|confirmed) ){0,2}`,
  "giu"
);
/** "Thyronorm 50 mcg", "takes Syndopa twice daily": a medicine under any name */
const DOSED = new RegExp(`${EDGE_A}([\\p{L}][\\p{L}-]{3,})(?=,? \\d+(?:[.,/]\\d+)? ?(?:mg|mcg|µg|iu|units?)${EDGE_Z})|${EDGE_A}(?:takes?|taking|took|prescribed|started on|put on|is on|was on) ([\\p{L}][\\p{L}-]{3,})(?= (?:once|twice|thrice|daily|every (?:day|night|morning)|tablets?|capsules?|injections?|at night|before (?:food|meals|bed)))`, "giu");
const NOT_MEDICINE = /^(?:about|than|over|under|least|most|nearly|around|dose|dosage|only|exactly|protein|weight|with|from|into|this|that|them|breaks?|notes?|calls?|photos?|meetings?|lessons?|classes)$/iu;
/** "Meera's migraine"; not "Roche's cancer drug" */
const WHOSE = /(?<![\p{L}\p{N}])(?!(?:today|yesterday|tomorrow|women|men|children|people|world|india|america|europe|china|britain)['’])\p{Lu}\p{Ll}+['’]s(?: (?:recent|chronic|severe|old|own))? $/iu;
const A_TOPIC = /^[ -](?:drugs?|research|markets?|awareness|foundation|units?|wards?|screening|care|centre|center|programme|program|vaccines?|medicines?|treatments?|studies|study|sales|charity|institute|department|tests?|data|pipeline|division)(?![\p{L}])/iu;

/** "Cancer Hospital", "diabetes research": a place or a field of work, also beside somebody */
const A_PLACE = /^[ -](?:research|hospitals?|institutes?|foundation|centre|center|awareness|markets?|sales|drugs?|charity|society|association|departments?|units?|wards?|clinics?|conference|campaign|specialist|nurse|patients?|vaccines?)(?![\p{L}])/iu;

const PHRASE = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N}'’/.-]*(?: [\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N}'’/.-]*){0,5}/u;
const PHRASE_END = / (?:and|or|but|in|on|at|since|last|this|next|by|after|before|when|while|who|which|that|for|from|during|because|as|with|he|she|they|it|is|was|has|had|will|so|then|yesterday|today|twice|once|daily|every|per|to|under|until|till|if|via|through|three|two)(?= |$)/iu;

/** "Allergies: penicillin". The first group is always about health; the others could be about a bug or a car */
const LABEL = new RegExp(
  `(?:^|[\\n|;{,(>*]|(?<=[.!?]) )[ \\t>*#_-]{0,6}["'“]?(?:((?:known |drug |food |current |present |past |regular |prescribed |chronic |family )*(?:allerg(?:y|ies)|medications?|medicines?|medical (?:condition|history|problem|issue|diagnosis)s?|health (?:condition|problem|issue|status)s?|pre-?existing (?:condition|disease|illness)s?(?: \\(?ped\\)?)?|co-?morbidit(?:y|ies)|chief complaints?|presenting complaints?|illness(?:es)?|ailments?|icd(?:-?\\d{1,2})?(?: ?codes?)?|rx|एलर्जी|बीमारी|दवा|दवाइयाँ|दवाई|रोग|निदान))|((?:provisional |final |primary |secondary |working |differential |clinical )*(?:diagnos[ei]s|impressions?|conditions?|symptoms?|treatments?|disease|disabilit(?:y|ies)|reason for (?:leave|absence|visit|admission)|cause of death)))["'”]?[ \\t]*(?:[*_]{1,2})?[ \\t]*[:：][ \\t*_]*["'“]?`,
  "giu"
);
/** The text is about a patient, so "Diagnosis:" is a doctor's and not a developer's */
const CLINICAL = new RegExp(`${EDGE_A}(?:patients?|doctor|physician|surgeon|hospital|clinic|nurse|ward|prescri\\p{L}+|medications?|allerg\\p{L}+|symptoms? of|blood pressure|\\d+(?:\\.\\d+)? ?(?:mg|mcg|ml)|icd-?1[01]|dob|date of birth|opd|ipd|uhid|mrn|मरीज़?|रोगी|अस्पताल|डॉक्टर)${EDGE_Z}`, "iu");
const NO_VALUE = /^(?:none|nil|no|n\/?a|not (?:known|applicable|available|any)|no known.*|unknown|normal|yes|good|bad|poor|fair|fit|healthy|stable|pending|tbd|test|new|used|excellent|same|as above|see .*|required|optional|left|right|mg|ok|-+)$/iu;
const ICD = /(?<![\w.])[A-TV-Z]\d{2}(?:\.[\dA-Z]{1,4})?(?![\w.])/g;

let words = new Set<string>();
let kept = false;

/** What an admin chose on the Rules page: hide health details (the default) or keep them; and words never hidden */
export function setHealthRules(r?: { health?: "hide" | "keep"; keep?: string[] }): void {
  kept = r?.health === "keep";
  words = new Set((r?.keep ?? []).map((w) => w.trim().toLowerCase()));
  setHealthKept(kept);
}
/** Part of what a masked text depends on */
export const healthRulesKey = (): string => (kept ? "keep" : [...words].join());

export interface HealthOpts {
  /** the text is a cell in a row about a person */
  person?: boolean;
  /** hide or keep for this text only ("Try it" on the Rules page, before saving) */
  keep?: boolean;
  /** terms already found in the text this is a section of */
  terms?: ReadonlySet<string>;
}
export interface HealthSpan {
  start: number;
  end: number;
  match: string;
}

const SENTENCE_END = /[.!?।](?=\s)|\n/g;
/** "staff no. HL-2291", "Dr. Rao", "approx. 40", "R. Iyer": a full stop that ends no sentence */
const SHORT_FORM = /(?<![\p{L}\p{N}])(?:\p{L}|dr|mr|mrs|ms|prof|shri|smt|kum|sr|jr|st|nos?|reg|regd|approx|emp|acct?|a\/c|ref|ext|tel|mob|ph|dept|est|vs|viz|etc|e\.g|i\.e|yrs?|hosp|adm|roll|govt|pvt|ltd|co|inc|aet|wt|ht)\.$/iu;
/** Does the sentence go on after this full stop or line end? A PDF breaks its lines in the middle of sentences */
function goesOn(text: string, at: number, mark: string): boolean {
  const next = text.slice(at + 1, at + 60);
  if (mark === ".") return SHORT_FORM.test(text.slice(Math.max(0, at - 10), at + 1)) || /^\s[ \t]{0,4}\p{Ll}/u.test(next);
  if (mark !== "\n" || !/^[ \t]{0,4}\p{Ll}/u.test(next) || /^[ \t]{0,4}[\p{L}\p{N}_ -]{1,30}[:=|]/u.test(next)) return false;
  const line = text.slice(Math.max(text.lastIndexOf("\n", at - 1) + 1, at - 400), at).trimEnd();
  return line.length >= 40 && !/[.!?:;|]$/.test(line);
}

/** Quick look: nothing below can match a text without one of these */
const MAYBE = new RegExp(`${KNOWN.source}|${EVERYDAY.source}|diagnos|allerg|prescribed|positive for|hospitali[sz]ed|medic(?:ation|ine|al)|illness|ailment|\\d ?(?:mg|mcg|µg|iu|units?)\\b|\\b(?:take|taking|took|put on|is on|was on|started on) |complaint|morbidit|\\bicd|\\brx\\b|sick leave|suffer|एलर्जी|बीमारी|दवा|रोग|निदान`, "iu");

/** Where a text tells something about a person's health. `namesIn` finds the people named in it; asked only when something in the text could be about health */
export function detectHealth(text: string, namesIn: () => ReadonlyArray<{ start: number; end: number }> = () => [], opts: HealthOpts = {}): HealthSpan[] {
  if ((opts.keep ?? kept) || !text) return [];
  const spans: HealthSpan[] = [];
  const add = (start: number, end: number) => {
    const raw = text.slice(start, end);
    const lead = /^[\s"'“(*_-]*/.exec(raw)![0].length;
    const s = start + lead;
    const e = end - /[\s"'”)*_.,;:!?-]*$/.exec(raw.slice(lead))![0].length;
    const match = text.slice(s, e);
    if (match.length < 2 || NO_VALUE.test(match) || NOT_HEALTH.test(match) || words.has(match.toLowerCase()) || isTypeWord(match) || !/[\p{L}]/u.test(match) || match.startsWith("TOK-") || /__CLK_|[\uE000-\uF8FF]/.test(match)) return;
    if (spans.some((x) => s < x.end && e > x.start)) return;
    spans.push({ start: s, end: e, match });
  };
  if (opts.terms?.size) {
    const lower = text.toLowerCase();
    for (const t of opts.terms) if (lower.includes(t)) for (const at of whole(text, t)) add(at, at + t.length);
  }
  if (!MAYBE.test(text)) return spans;

  const names = namesIn();
  const ends = [0];
  for (const m of text.matchAll(SENTENCE_END)) if (!goesOn(text, m.index!, m[0])) ends.push(m.index! + m[0].length);
  ends.push(text.length);
  const sentence = (at: number): [number, number] => {
    let lo = 0;
    let hi = ends.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (ends[mid] <= at) lo = mid;
      else hi = mid;
    }
    return [ends[lo], ends[hi]];
  };
  const about = new Map<number, boolean>();
  const personIn = (at: number): boolean => {
    if (opts.person) return true;
    const [from, to] = sentence(at);
    let is = about.get(from);
    if (is === undefined) {
      is = names.some((n) => n.start < to && n.end > from) || SOMEBODY.test(text.slice(Math.max(from, at - 2000), Math.min(to, at + 2000))) || subjectIn(text.slice(Math.max(from, at - 400), Math.min(to, at + 400)));
      about.set(from, is);
    }
    return is;
  };

  // what follows "Allergies:", one token for each thing listed
  let clinical: boolean | undefined;
  for (const m of text.matchAll(LABEL)) {
    const from = m.index! + m[0].length;
    const stop = /[\n|;"”{}[\]<>=$]|\\[nrt]|\. |, ?["'“]|, (?=\p{L}[\p{L} ]{1,24}:)/u.exec(text.slice(from, from + 400));
    const end = from + (stop ? stop.index : Math.min(400, text.length - from));
    const value = text.slice(from, end);
    if (!value.trim() || /[(]{1}\)|[_\w]\(|->|::|\$\{/.test(value)) continue;
    const sure = !!m[1] || isKnown(value) || EVERYDAY.test(value);
    if (!sure) {
      clinical ??= !!opts.person || CLINICAL.test(text);
      if (!clinical || !/^(?:.*diagnos|.*impression|.*disease|cause of death)/iu.test(m[2] ?? "")) continue;
    }
    if (m[1] && value.trim().split(/\s+/).length > 40) continue;
    let at = from;
    for (const piece of value.split(/(, | and | & | \/ | व | और )/u)) {
      if (!/^(?:, | and | & | \/ | व | और )$/u.test(piece)) add(at, at + piece.length);
      at += piece.length;
    }
  }
  const labelled = spans.length > 0;

  // a cell of a row about a person that holds nothing but an everyday complaint ("Fever", "Back pain")
  if (opts.person) {
    const cell = /^\s*(.{2,40}?)[\s.]*$/u.exec(text)?.[1];
    if (cell && EVERYDAY.exec(cell)?.[0].length === cell.length && !ALSO_THINGS.test(cell)) add(text.indexOf(cell), text.indexOf(cell) + cell.length);
  }

  // "diagnosed with …", "his stroke"
  for (const m of text.matchAll(SAID)) {
    const from = m.index! + m[0].length;
    const phrase = PHRASE.exec(text.slice(from, from + 120))?.[0];
    if (!phrase) continue;
    const cut = PHRASE_END.exec(phrase);
    const what = (cut ? phrase.slice(0, cut.index) : phrase).replace(/[.\s]+$/, "");
    const plain = /^(?:has|had|have|is|was|am|being|with|takes|taking|on) /iu.test(m[0]);
    const near = EVERYDAY.exec(what);
    if (near && (!plain || near.index === 0) && (personIn(m.index!) || MY_OWN.test(text.slice(Math.max(0, from - 100), from)))) {
      // "had a stroke" is health; "has stress tests" and "on sugar prices" are not
      if (!plain || near[0].length === what.length) add(from + near.index, from + near.index + near[0].length);
      continue;
    }
    if (m[1] && !isKnown(what) && (personIn(m.index!) || MY_OWN.test(`${text.slice(Math.max(0, m.index! - 60), m.index!)} `.replace(/ +$/, " ")))) add(from, from + what.length);
  }
  for (const m of text.matchAll(new RegExp(`${EDGE_A}(?:his|her|[\\p{L}]+['’]s) (${EVERYDAY.source})`, "giu"))) {
    const at = m.index! + m[0].length - m[1].length;
    if (/^(?:strokes?|depression|anxiety|panic|insomnia|obesity|fracture|concussion|addiction|surgery|high blood|arthritis)/i.test(m[1]) && personIn(at)) add(at, at + m[1].length);
  }

  // illnesses and medicines, where the sentence has a person in it or the whole text is somebody's record
  const record = labelled && (CLINICAL.test(text) || names.length > 0 || !!opts.person);
  for (const m of text.matchAll(KNOWN)) {
    const lead = LEAD.exec(m[0])?.[0].length ?? 0;
    const start = m.index! + lead;
    const end = m.index! + m[0].length;
    const whose = /\p{Lu}/u.test(text[Math.max(0, text.lastIndexOf(" ", start - 2) + 1)] ?? "") && WHOSE.test(text.slice(Math.max(0, start - 60), start)) && !A_TOPIC.test(text.slice(end, end + 14));
    if (!record && !opts.person && A_PLACE.test(text.slice(end, end + 16))) continue;
    if (record || whose || personIn(start) || MY_OWN.test(text.slice(Math.max(0, start - 100), start))) add(start, end);
  }
  for (const m of text.matchAll(DOSED)) {
    const what = m[1] ?? m[2];
    const at = m[1] ? m.index! : m.index! + m[0].length - what.length;
    if (NOT_MEDICINE.test(what)) continue;
    if (record || personIn(at) || MY_OWN.test(text.slice(Math.max(0, at - 100), at))) add(at, at + what.length);
  }
  if (record || spans.length) for (const m of text.matchAll(ICD)) if (record || /icd/i.test(text.slice(Math.max(0, m.index! - 30), m.index!))) add(m.index!, m.index! + m[0].length);

  // the same thing named again elsewhere in the text
  for (const t of new Set(spans.map((s) => s.match.toLowerCase()))) if (t.length >= 4) for (const at of whole(text, t)) add(at, at + t.length);
  return spans.sort((a, b) => a.start - b.start);
}

function* whole(text: string, term: string): Generator<number> {
  const lower = text.toLowerCase();
  if (lower.length !== text.length) return; // a letter that changes length in lower case would shift the places
  for (let at = lower.indexOf(term); at >= 0; at = lower.indexOf(term, at + term.length)) {
    if (!/[\p{L}\p{M}\p{N}_]/u.test(text[at - 1] ?? "") && !/[\p{L}\p{M}\p{N}_]/u.test(text[at + term.length] ?? "")) yield at;
  }
}
