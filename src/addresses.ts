// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Street addresses in plain text, by rule. The models read only what a person typed, so files, command output
 * and notes columns depend on this. A house number and a kind of street ("14 Lake View Road"), a flat or plot
 * with its building or area ("Flat 302, Sunrise Apartments, MG Road"), or a labelled address line. A street
 * with no number ("Wall Street") is left alone, and so is the city after it: an answer may depend on it.
 */
export interface AddressHit {
  match: string;
  start: number;
  end: number;
}

const CAP = String.raw`\p{Lu}[\p{L}'’.-]{0,24}`;
const ORD = String.raw`\d{1,3}(?:st|nd|rd|th|ST|ND|RD|TH)`;
// Gaps are at most three spaces: an open-ended gap takes seconds on a long run of spaces.
/** kinds of street that are rarely anything else */
const withCapitals = (words: string) => `${words}|${words.toUpperCase()}`;
const STREET = withCapitals("Road|Rd|Street|St|Avenue|Ave|Lane|Ln|Boulevard|Blvd|Terrace|Crescent|Cres|Highway|Hwy|Parkway|Pkwy|Mews|Grove|Gardens|Marg|Nagar|Colony|Layout|Gali|Salai|Chowk|Vihar|Enclave|Sarani|Bagh|Kunj|Residency|Esplanade|Quay|Embankment");
/** kinds that are also ordinary words: only with a capital, and not after NOT_STREET */
const STREET_WORD = withCapitals("Approach|Drive|Dr|Court|Ct|Place|Pl|Square|Sq|Close|Way|Circle|Cir|Trail|Hill|Walk|Row|Rise|Cross|Main|View");
const NOT_STREET = "Google|Hard|USB|Flash|Shared|Disk|Tape|Thumb|Supreme|High|District|Federal|Market|Auto|Milky|One|Two|Half|First|Second|Third|Red|Blue|Green|Inner|Street|Grid|List|Table|Tree|Page|Web|Admin|New|The|A|An|In|On|To|Of";
/** parts of an address after (or before) its street: "Sunrise Apartments", "Sector 21", "HSR Layout" */
const AREA = String.raw`(?:(?:Sector|Phase|Stage|Block|Ward|Level|Floor|Wing|Tower|Cross|Main)[ \t]{1,3}[A-Z0-9][A-Z0-9-]{0,4}|${ORD}[ \t]{1,3}(?:Cross|Main|Floor|Block|Phase|Stage|Avenue|Street|Lane)(?:[ \t]{1,3}(?:Road|Rd))?|(?:${CAP}[ \t]{1,3}){1,3}(?:${STREET}|Apartments?|Apts?|Towers?|Residency|Residences?|Heights|Society|Complex|Building|Bldg|House|Mansions?|Villas?|Hills|Kunj|Meadows|Extension|Extn|Estate|Park|Plaza|Cross|Main)|\p{Lu}\p{L}{2,20}(?:nagar|puram|pura|wadi|halli|palya|pet))(?![\p{L}\p{N}])\.?`;
/** "Road Trips", "Street View": the street word belongs to what follows */
const NOT_AFTER = String.raw`(?![ \t]{1,3}(?:Trips?|Maps?|View|Fighter|Shows?|Tests?|Works?|Safety|Closures?|Race|Runner|Food|Art|Style|Price|Journal|sessions?)(?![\p{L}]))`;
const NUMBER = String.raw`\d{1,5}[A-Za-z]?(?:[/-]\d{1,4}[A-Za-z]?){0,3}`;
const DIRECTION = String.raw`(?:(?:N|S|E|W|NE|NW|SE|SW|North|South|East|West)\.?[ \t]{1,3})?`;
/** not in the middle of a number, a word, a price or a path */
const START = String.raw`(?<![\p{L}\p{N}_$€£₹#@/\\.-])(?!(?<=\d,)\d{3}(?!\d))`;

const rx = (body: string, flags = "gu") => new RegExp(body, flags);
const ANCHORS: Array<{ rx: RegExp; ok?: (m: RegExpExecArray, text: string) => boolean }> = [
  // 14 Lake View Road, 310 W 72nd Street, 90 Feet Road
  { rx: rx(`${START}#?${NUMBER},?[ \\t]{1,3}${DIRECTION}(?:(?:${CAP}|${ORD})[ \\t]{1,3}){1,4}?(?:${STREET})(?![\\p{L}\\p{N}])${NOT_AFTER}\\.?`), ok: notYearOrRank },
  { rx: rx(`${START}#?${NUMBER},?[ \\t]{1,3}${DIRECTION}(?:(?:${CAP}|${ORD})[ \\t]{1,3}){0,3}(?!(?:${NOT_STREET})[ \\t])(?:${CAP}|${ORD})[ \\t]{1,3}(?:${STREET_WORD})(?![\\p{L}\\p{N}])\\.?`), ok: (m, t) => notYearOrRank(m, t) && endsLikeAddress(m, t) },
  // 27, 4th Cross / #114, 2nd Main
  { rx: rx(`(?<![\\p{L}\\p{N}_$€£₹@/\\\\.-])#?${NUMBER},[ \\t]{0,3}${ORD}[ \\t]{1,3}(?:Cross|Main|Avenue|Street|Block|Phase|Stage|Floor)(?:[ \\t]{1,3}(?:Road|Rd))?(?![\\p{L}\\p{N}])`) },
  // Flat 302, Plot No. 56, H.No. 5-9-22/1 - with a building or an area after it
  { rx: rx(`(?<![\\p{L}\\p{N}_])(?:(?:Flat|Apt\\.?|Apartment|House|Plot|Door|Shop|Unit|Suite|Villa|Room|Office|Block|H\\.?|D\\.?)[ \\t]{0,3}(?:No\\.?|Number|#)?[ \\t:]*[A-Z]?-?${NUMBER}|[A-Z]{1,2}-?\\d{1,4}[A-Z]?),[ \\t]{0,3}\\r?\\n?[ \\t]{0,3}(?:${CAP}[ \\t]{1,3}){0,3}?${AREA}`) },
  // H.No. 5-9-22/1 and "Door No 12-3-45" mean a house on their own
  { rx: rx(`(?<![\\p{L}\\p{N}_])(?:(?:H|D)\\.?[ \\t]?No\\.?|(?:House|Door|Flat|Plot)[ \\t]{1,3}No\\.?)[ \\t:]*[A-Z]?-?${NUMBER}(?![\\p{L}\\p{N}%])`) },
  // in lower case only after words that announce an address
  { rx: rx(`(?<=\\b(?:address(?: is)?|deliver(?:ed)? to|ship(?:ped)? to|send (?:it |this )?to|liv(?:e|es|ed|ing) at|stay(?:s|ing)? at|resid(?:es|ing) at|located at)[ \\t:]{1,3})${NUMBER},?[ \\t]{1,3}(?:(?!(?:way|lane|the|of|a|an|km|miles?|blocks?)\\b)[a-z]{2,20}[ \\t]{1,3}){1,4}(?:road|rd|street|st|avenue|ave|lane|marg|nagar|colony|boulevard|highway|drive|view|place|court|close|residency)(?![\\p{L}\\p{N}])`, "giu") },
  // 3rd Floor, Orchid Towers, Residency Road
  { rx: rx(`(?<![\\p{L}\\p{N}_])(?:${ORD}|Ground|First|Second|Third)[ \\t]{1,3}[Ff]loor,[ \\t]{0,3}${AREA}`) },
  // land records: Survey No. 45/2
  { rx: rx(`(?<![\\p{L}\\p{N}_])(?:Survey|Khasra|Khata|Gat|CTS)[ \\t]{1,3}No\\.?[ \\t:]*${NUMBER}(?![\\p{L}\\p{N}%])`) },
  // a street and number confirmed by the postcode and city after it: Am Markt 5, 28195 Bremen
  { rx: rx(`(?<![\\p{L}\\p{N}_])(?:${CAP}[ \\t]{1,3}){1,4}\\d{1,4}[a-z]?(?=,[ \\t]{0,3}\\r?\\n?[ \\t]{0,3}(?:[A-Z]{1,2}-)?\\d{4,5}[ \\t]{1,3}\\p{Lu}\\p{Ll}{2})`), ok: (m) => !/^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b|^(?:Chapter|Section|Figure|Table|Page|Version|Volume|Part|Article)\b/.test(m[0]) },
  // Polish, Swedish, Danish, Norwegian, Finnish
  { rx: rx(`(?<![\\p{L}\\p{N}_])(?:(?:ul|al|os|pl)\\.[ \\t]{1,3}(?:${CAP}[ \\t]{1,3}){1,3}|\\p{Lu}\\p{L}{2,24}(?:gatan|vägen|gränd|vej|gade|gata|veien|katu)[ \\t]{1,3})\\d{1,4}[A-Za-z]?(?![\\p{L}\\p{N}])`) },
  // P.O. Box 4417
  { rx: rx(`(?<![\\p{L}\\p{N}_])(?:P\\.?[ \\t]?O\\.?|Post(?:al)?)[ \\t]{0,3}Box[ \\t]{0,3}(?:No\\.?[ \\t]{0,3})?\\d{1,7}(?![\\p{L}\\p{N}])`, "giu") },
  // German and Dutch: Goethestraße 23, Berliner Straße 7a, Prinsengracht 263
  { rx: rx(`(?<![\\p{L}\\p{N}_])(?:\\p{Lu}[\\p{L}.-]{1,30}(?:straße|strasse|str\\.|platz|allee|gasse|damm|ufer|weg|straat|laan|gracht|plein|kade)|(?:\\p{Lu}[\\p{L}-]{1,20}[ \\t]{1,3}){1,3}(?:Straße|Strasse|Str\\.|Platz|Allee))[ \\t]{1,3}\\d{1,4}(?:[ \\t]?[a-z])?(?![\\p{L}\\p{N}])`) },
  // French: 27 bis, rue des Lilas
  { rx: rx(`${START}\\d{1,4}(?:[ \\t]?(?:bis|ter))?,?[ \\t]{1,3}(?:rue|avenue|boulevard|bd|place|chemin|allée|impasse|quai|cours|route)[ \\t]{1,3}(?:(?:de|du|des|la|le|les|et|d'|l'|d’|l’)[ \\t]{0,3}){0,3}\\p{Lu}[\\p{L}'’-]{1,24}(?:[ \\t-]\\p{Lu}[\\p{L}'’-]{1,24}){0,3}`, "gu") },
  // Spanish, Italian, Portuguese: Calle de Alcalá 142, Via Garibaldi 19, Rua das Flores, 85
  { rx: rx(`(?<![\\p{L}\\p{N}_])(?:Calle|C/|Avenida|Avda\\.?|Paseo|Plaza|Carrer|Via|Viale|Piazza|Corso|Rua|Travessa|Alameda|Largo)[ \\t]{1,3}(?!(?:Flight|Email|Bus|Train|Route|Phone|Web|Port|Line|Gate|Step|Page)\\b)(?:(?:de|del|della|dei|di|da|das|do|dos|la|las|los|el)[ \\t]{1,3}){0,2}\\p{Lu}[\\p{L}'’-]{1,24}(?:[ \\t]{1,3}(?:(?:de|del|da|do|di)[ \\t]{1,3})?\\p{Lu}[\\p{L}'’-]{1,24}){0,3},?[ \\t]{1,3}(?:n[.º°]?[ \\t]{0,3})?\\d{1,5}[A-Za-z]?(?![\\p{L}\\p{N}])`) },
  // Address: the rest of the line, when it reads like one
  { rx: rx(`(?<=(?<![\\p{L}\\p{N}_])(?:(?:home|street|postal|mailing|billing|shipping|delivery|permanent|current|residential)[ _]address|address|residence)"?[ \\t]{0,3}[:=][ \\t]{0,3}"?)[^\\s"'\`<>(){}\\[\\]=;|][^"\`<>(){}\\[\\]=;|\\r\\n\\t]{6,120}`, "giu"), ok: (m) => readsLikeAddress(m[0]) }
];

/** "In 2024 Wall Street fell", "the top 5 High Street banks" */
function notYearOrRank(m: RegExpExecArray, text: string): boolean {
  const before = text.slice(Math.max(0, m.index - 12), m.index);
  if (/\b(?:top|best|these|those|all|version|v|chapter|step|page|line|release|season|episode|figure|fig\.?|table|ticket|sprint),?[ \t]{1,3}$/i.test(before)) return false;
  return !(/^(?:19|20)\d\d[ \t]/.test(m[0]) && /\b(?:in|since|by|from|until|till|of|during|after|before|for|and|the|early|late|mid)[ \t]{1,3}$/i.test(before));
}

/** "12 Kingfisher Close," but not "4 Market Close adjustments": an ordinary word must end the phrase */
function endsLikeAddress(m: RegExpExecArray, text: string): boolean {
  return /^(?:\s*(?:$|[,;:.!?)"'|\r\n<])|\s+(?:in|near|by|on|and|is|was|has|opposite|behind|before|after|today|tomorrow|this|last|next)\b)/.test(text.slice(m.index + m[0].length, m.index + m[0].length + 16));
}

/** A labelled line: some words, a number, no web address, e-mail or code */
function readsLikeAddress(v: string): boolean {
  if (/@|:\/\/|\b0x|\d+\.\d+\.\d+\.\d+|[0-9a-f]{2}:[0-9a-f]{2}:|\$|\+\+|::|\w\.\w{2,}/i.test(v)) return false;
  const words = v.match(/(?<![\p{L}\p{N}])\p{Lu}\p{L}{2,}/gu) ?? [];
  return /\d/.test(v) && words.length >= 2;
}

const FOLLOW_AREA = new RegExp(`^(?:[ \\t]{0,3},[ \\t]{0,3}\\r?\\n?[ \\t]{0,3}|[ \\t]{0,3}\\r?\\n[ \\t]{0,3})(?:near[ \\t]{1,3}|opp\\.?[ \\t]{1,3}|behind[ \\t]{1,3})?${AREA}`, "u");
/** "... Rd Apt 12" */
const FOLLOW_UNIT = /^,?[ \t]{1,3}(?:Apt\.?|Apartment|Unit|Suite|Ste\.?|Flat|Floor)[ \t]{0,3}(?:No\.?|#)?[ \t]{0,3}[A-Z]?-?\d{1,5}[A-Z]?(?![\p{L}\p{N}%])/u;
/** an unknown part is taken only when more of the address follows it; the last part is the city */
const FOLLOW_ANY = new RegExp(`^,[ \\t]{1,3}${CAP}(?:[ \\t]{1,3}${CAP}){0,2}(?=,[ \\t]{1,3}\\p{Lu})`, "u");
/** "Flat 3, " or "Suite 400, " or "Sunrise Apartments, " in front of the street */
const LEAD = new RegExp(`(?:(?<![\\p{L}\\p{N}_])(?:(?:Flat|Apt\\.?|Apartment|Unit|Suite|Shop|Room|Office|Floor|Block)[ \\t]{0,3}(?:No\\.?|#)?[ \\t]{0,3}[A-Z]?-?\\d{1,5}[A-Z]?|${AREA}),[ \\t]{0,3}){1,3}$`, "u");

export function detectStreetAddresses(text: string): AddressHit[] {
  if (!text || !/\d/.test(text)) return [];
  const found: Array<{ start: number; end: number }> = [];
  for (const a of ANCHORS) {
    a.rx.lastIndex = 0;
    for (let m = a.rx.exec(text); m; m = a.rx.exec(text)) {
      if (m[0].includes("__CLK_") || (a.ok && !a.ok(m, text))) {
        // look again just behind the number: "top 5 High Street, 12 Park Road" holds a real one
        a.rx.lastIndex = m.index + Math.max(1, /^#?\w*/.exec(m[0])![0].length);
        continue;
      }
      let end = m.index + m[0].length;
      for (let i = 0; i < 5; i++) {
        const rest = text.slice(end, end + 120);
        const more = FOLLOW_UNIT.exec(rest) ?? FOLLOW_AREA.exec(rest) ?? FOLLOW_ANY.exec(rest);
        if (!more) break;
        end += more[0].length;
      }
      const lead = LEAD.exec(text.slice(Math.max(0, m.index - 100), m.index));
      let start = lead ? m.index - lead[0].length : m.index;
      while (/[\s,.]/.test(text[end - 1])) end--;
      while (/[\s,]/.test(text[start])) start++;
      found.push({ start, end });
      a.rx.lastIndex = Math.max(end, m.index + 1);
    }
  }
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  const out: AddressHit[] = [];
  for (const f of found) {
    const last = out[out.length - 1];
    if (last && f.start < last.end) {
      if (f.end > last.end) Object.assign(last, { end: f.end, match: text.slice(last.start, f.end) });
    } else out.push({ ...f, match: text.slice(f.start, f.end) });
  }
  return out;
}
