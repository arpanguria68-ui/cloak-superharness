// SPDX-License-Identifier: AGPL-3.0-only
import ontologyData from "./ontology.json" with { type: "json" };
import { detectPrimaryConceptForValue, excelSerialToIso, isLikelyExcelSerialDate } from "./regex.js";
import { effectiveHandling } from "./compliance.js";
import { EXTRA_ALIASES, IDENTIFIER_CONCEPTS } from "./identifiers.js";
import { ColumnProfile, OntologyConcept, OntologySchema, ReviewAction, Row } from "./types.js";

export const ontology: OntologySchema = ontologyData as OntologySchema;

// Global identifier catalogue (HIPAA, GDPR and national IDs): one entry there adds the concept here
for (const c of IDENTIFIER_CONCEPTS) {
  ontology.concepts[c.concept] ??= {
    tier: c.tier,
    handling: c.handling,
    coherenceGroup: c.coherenceGroup,
    description: c.description,
    aliases: c.aliases
  } as OntologyConcept;
}
for (const [concept, aliases] of Object.entries(EXTRA_ALIASES)) {
  const def = ontology.concepts[concept];
  if (def) def.aliases = [...new Set([...def.aliases, ...aliases])];
}

/**
 * Catalogue concepts and aliases are many and specific ("bsn", "cap", "nhs number"): they match a header
 * exactly, or as a substring only when the alias is long and inside the header, and never by the fuzzy
 * description match (where "Risk Rating" would look like "routing number").
 */
const CATALOGUE_CONCEPTS = new Set(IDENTIFIER_CONCEPTS.map((c) => c.concept));
const STRICT_ALIASES = new Set([
  ...IDENTIFIER_CONCEPTS.flatMap((c) => c.aliases),
  ...Object.values(EXTRA_ALIASES).flat()
].map((a) => normalizeHeader(a)));

export function normalizeHeader(header: string): string {
  return header
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function charNgrams(text: string, n = 3): Map<string, number> {
  const clean = ` ${text.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").trim()} `;
  const map = new Map<string, number>();
  for (let i = 0; i <= clean.length - n; i++) {
    const g = clean.slice(i, i + n);
    map.set(g, (map.get(g) ?? 0) + 1);
  }
  return map;
}

export function cosineSimilarityMaps(a: Map<string, number>, b: Map<string, number>): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const [, v] of a) normA += v * v;
  for (const [, v] of b) normB += v * v;
  if (normA === 0 || normB === 0) return 0;
  for (const [k, v] of a) {
    const bv = b.get(k);
    if (bv) dot += v * bv;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function matchHeaderToConcept(
  header: string,
  enableHybridSemantic: boolean
): { concept: string | null; score: number; method: "alias" | "semantic" | "none" } {
  const norm = normalizeHeader(header);
  if (!norm) return { concept: null, score: 0, method: "none" };

  let bestConcept: string | null = null;
  let bestScore = 0;

  for (const [conceptName, def] of Object.entries(ontology.concepts)) {
    for (const alias of def.aliases) {
      const normAlias = normalizeHeader(alias);
      if (norm === normAlias) {
        return { concept: conceptName, score: 0.5, method: "alias" };
      }
      const loose = STRICT_ALIASES.has(normAlias)
        ? normAlias.length >= 8 && norm.includes(normAlias)
        : norm.includes(normAlias) || normAlias.includes(norm);
      if (loose) {
        const s = 0.36;
        if (s > bestScore) {
          bestScore = s;
          bestConcept = conceptName;
        }
      }
    }
  }

  if (bestConcept && bestScore >= 0.35) {
    return { concept: bestConcept, score: bestScore, method: "alias" };
  }

  if (enableHybridSemantic) {
    const headerVec = charNgrams(norm, 3);
    let semConcept: string | null = null;
    let semSim = 0;
    for (const [conceptName, def] of Object.entries(ontology.concepts)) {
      if (CATALOGUE_CONCEPTS.has(conceptName)) continue;
      const targetText = `${normalizeHeader(conceptName)} ${def.aliases.join(" ")} ${def.description}`;
      const sim = cosineSimilarityMaps(headerVec, charNgrams(targetText, 3));
      if (sim > semSim) {
        semSim = sim;
        semConcept = conceptName;
      }
    }
    if (semConcept && semSim >= 0.24) {
      return { concept: semConcept, score: Math.min(0.45, semSim * 0.85), method: "semantic" };
    }
  }

  return { concept: null, score: 0, method: "none" };
}

function computeShapeConsistency(values: string[]): number {
  if (values.length === 0) return 0;
  const shapes = values.map((v) =>
    v
      .trim()
      .replace(/[A-Z]/g, "A")
      .replace(/[a-z]/g, "a")
      .replace(/\d/g, "0")
  );
  const counts = new Map<string, number>();
  for (const s of shapes) counts.set(s, (counts.get(s) ?? 0) + 1);
  const maxFreq = Math.max(...counts.values());
  return maxFreq / values.length >= 0.6 ? 0.1 : (maxFreq / values.length) * 0.1;
}

export function classifyColumns(
  headers: string[],
  sample: Row[],
  opts?: { enableHybridSemantic?: boolean }
): ColumnProfile[] {
  const enableHybrid = opts?.enableHybridSemantic ?? false;

  const profiles: ColumnProfile[] = headers.map((header) => {
    const rawValues = sample
      .map((r) => r[header])
      .filter((v) => v !== null && v !== undefined && String(v).trim() !== "");

    const strValues = rawValues.map((v) => {
      if (typeof v === "number" && isLikelyExcelSerialDate(v)) {
        return excelSerialToIso(v) ?? String(v);
      }
      return String(v).trim();
    });

    const headerMatch = matchHeaderToConcept(header, enableHybrid);

    // Regex tally across sample values
    const regexCounts = new Map<string, number>();
    for (const val of strValues) {
      const hit = detectPrimaryConceptForValue(val);
      if (hit) {
        regexCounts.set(hit.concept, (regexCounts.get(hit.concept) ?? 0) + hit.confidence);
      }
    }

    let topRegexConcept: string | null = null;
    let topRegexRate = 0;
    if (strValues.length > 0) {
      for (const [c, sumConf] of regexCounts.entries()) {
        const rate = sumConf / strValues.length;
        if (rate > topRegexRate) {
          topRegexRate = rate;
          topRegexConcept = c;
        }
      }
    }

    const shapeConsistency = computeShapeConsistency(strValues);

    // Combine signals
    let chosenConcept = "FreeText";
    let confidence = 0;
    let method: ColumnProfile["method"] = "none";

    if (headerMatch.concept && topRegexConcept) {
      if (headerMatch.concept === topRegexConcept) {
        chosenConcept = headerMatch.concept;
        confidence = Math.min(1, headerMatch.score + Math.min(0.4, topRegexRate * 0.4) + shapeConsistency);
        method = headerMatch.method === "semantic" ? "semantic-hybrid" : "header+regex";
      } else if (topRegexRate >= 0.6) {
        chosenConcept = topRegexConcept;
        confidence = Math.min(1, Math.min(0.4, topRegexRate * 0.45) + shapeConsistency + 0.35);
        method = "regex";
      } else {
        chosenConcept = headerMatch.concept;
        confidence = Math.min(1, headerMatch.score + shapeConsistency);
        method = headerMatch.method === "semantic" ? "semantic-hybrid" : "header-only";
      }
    } else if (headerMatch.concept) {
      chosenConcept = headerMatch.concept;
      confidence = Math.min(1, headerMatch.score + (chosenConcept === "PersonName" || chosenConcept === "StreetAddress" ? shapeConsistency : 0));
      method = headerMatch.method === "semantic" ? "semantic-hybrid" : "header-only";
    } else if (topRegexConcept && topRegexRate >= 0.3) {
      chosenConcept = topRegexConcept;
      confidence = Math.min(1, Math.min(0.55, topRegexRate * 0.6) + shapeConsistency + 0.25);
      method = "regex";
    } else {
      chosenConcept = "FreeText";
      confidence = 0.2;
      method = "none";
    }

    // Plain numbers under a header that names a measure ("Total", "Balance", "Credit Limit", "Price")
    // are amounts, not postcodes: 6-digit balances look exactly like Indian PIN codes, and swapping
    // them breaks every sum, ranking and filter the model is asked to do.
    const MEASURE_WORDS = /\b(amount|amt|balance|total|sum|price|cost|fee|charges?|revenue|income|salary|spend|spent|limit|value|profit|loss|qty|quantity|count|score|units)\b/i;
    if (chosenConcept === "Postcode" && method === "regex" && headerMatch.concept !== "Postcode" && MEASURE_WORDS.test(header.replace(/[_-]+/g, " ")) &&
        strValues.length > 0 && strValues.every((v) => /^-?[\d,]+(\.\d+)?$/.test(v))) {
      chosenConcept = "Amount";
      confidence = 0.8;
      method = "header-only";
    }

    // Special guard: 9-digit SSN only classified as SSN when header indicates SSN
    if (chosenConcept !== "SSN" && headerMatch.concept === "SSN") {
      chosenConcept = "SSN";
      confidence = Math.max(confidence, 0.85);
    }

    // Unique long numbers are identifiers whatever the header says ("serial", "ref", unnamed columns:
    // account, card, customer or device numbers). Left unclassified, free-text scanning finds no
    // pattern in a bare 15-digit number and it would go out in clear. A recognised ID type keeps its
    // type; columns whose header names a measure (amount, salary, date) are left alone.
    const digitVals = strValues.map((v) => v.replace(/[\s-]/g, ""));
    const longDigitShare = digitVals.filter((v) => /^\d{8,}$/.test(v)).length / Math.max(1, digitVals.length);
    const distinctShare = new Set(digitVals).size / Math.max(1, digitVals.length);
    const measureHeader = !!headerMatch.concept && ["Amount", "Salary", "Date", "DateOfBirth", "StockLevel", "VendorCost", "ClinicalDate", "CardExpiry", "AgeOver89"].includes(headerMatch.concept);
    // dates written as 2026-01-20 or 20/01/2026 are not identifiers, whatever the header
    const dateShare = strValues.filter((v) => /^\d{4}-\d{2}-\d{2}/.test(v) || /^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}$/.test(v)).length / Math.max(1, strValues.length);
    const weakOrPatternOnly = confidence < 0.8 || (method === "regex" && headerMatch.concept !== chosenConcept);
    if (strValues.length >= 5 && longDigitShare >= 0.9 && distinctShare >= 0.9 && !measureHeader && dateShare < 0.9 && weakOrPatternOnly) {
      const ID_CONCEPTS = ["Phone", "BankAccount", "CardNumber", "Aadhaar", "IBAN", "CustomerId", "EmployeeId", "HealthId", "Passport"];
      // Keep a specific ID type only when the header backs it up; a bare value pattern isn't enough
      // (catalogue identifiers named by their header, e.g. "NHS Number", keep their own type too)
      if (!((ID_CONCEPTS.includes(chosenConcept) || CATALOGUE_CONCEPTS.has(chosenConcept)) && headerMatch.concept === chosenConcept)) chosenConcept = "CustomerId";
      confidence = 0.85;
      method = "unique-id";
    }

    // Fail closed on unplaced label columns. A column the classifier can't place, whose values are
    // short labels (a few words, no lowercase words after the first) with many distinct entries, is
    // almost always names, places or organisations: free-text scanning finds no pattern in "Kolhapur"
    // or "Tata Steel", so it would go out in clear. Decided by the values, not the header.
    // Sentence-like text ("Cash deposit at branch") and low-cardinality labels ("Male", "Pending")
    // are left alone.
    if (confidence < 0.5 && strValues.length >= 10) {
      const labelLike = strValues.filter((v) => {
        if (v.length > 40 || !/[A-Za-z]/.test(v) || /^[\d\s.,:/+-]+$/.test(v)) return false;
        const words = v.split(/\s+/);
        return words.length <= 4 && words.slice(1).every((w) => !/^[a-z]/.test(w));
      }).length;
      // Variety must come from the letters: "item 1" ... "item 19" are one label with a counter
      const distinct = new Set(strValues.map((v) => v.toLowerCase().replace(/\d+/g, "#"))).size;
      if (labelLike / strValues.length >= 0.7 && distinct >= 20 && distinct / strValues.length >= 0.2) {
        // Keep a textual concept the header already suggested (nicer fakes), else a generic token
        // (only one that is actually replaced: a pass-through guess like "Country" for "NATIONAL ID"
        // would send every value in clear)
        const TEXT_CONCEPTS = ["PersonName", "StreetAddress", "City", "CompanyName", "SupplierName"];
        const keeps = TEXT_CONCEPTS.includes(chosenConcept) && ontology.concepts[chosenConcept]?.handling === "replace";
        if (!keeps) chosenConcept = "QuasiIdentifier";
        confidence = 0.6;
        method = "high-cardinality";
      }
    }

    const def = ontology.concepts[chosenConcept] ?? ontology.concepts.FreeText;
    const action: ReviewAction =
      confidence >= 0.8 ? "auto" : confidence >= 0.5 ? "review" : "ignore";

    return {
      name: header,
      concept: chosenConcept,
      tier: def.tier,
      handling: effectiveHandling(chosenConcept, def.handling),
      confidence: Number(confidence.toFixed(2)),
      action,
      method,
      regexHitRate: Number(topRegexRate.toFixed(2)),
      shapeConsistency: Number(shapeConsistency.toFixed(2)),
      sampleValues: strValues.slice(0, 3)
    };
  });

  // Neighbour boosts (e.g., StreetAddress next to City/Postcode, PersonName next to Email)
  const conceptsPresent = new Set(profiles.map((p) => p.concept));
  for (const p of profiles) {
    if (p.concept === "StreetAddress" && (conceptsPresent.has("City") || conceptsPresent.has("Postcode"))) {
      p.confidence = Number(Math.min(1, p.confidence + 0.3).toFixed(2));
      if (p.confidence >= 0.8) p.action = "auto";
      p.method = p.method === "header-only" ? "neighbour-boost" : p.method;
    }
    if (p.concept === "PersonName" && (conceptsPresent.has("Email") || conceptsPresent.has("Phone"))) {
      p.confidence = Number(Math.min(1, p.confidence + 0.3).toFixed(2));
      if (p.confidence >= 0.8) p.action = "auto";
      p.method = p.method === "header-only" ? "neighbour-boost" : p.method;
    }
    if (p.concept === "CustomerId" && p.method === "header-only") {
      p.confidence = Number(Math.min(1, p.confidence + 0.35).toFixed(2));
      if (p.confidence >= 0.8) p.action = "auto";
    }
    if ((p.concept === "City" || p.concept === "CompanyName" || p.concept === "Salary" || p.concept === "DateOfBirth") && p.method === "header-only") {
      p.confidence = Number(Math.min(1, p.confidence + 0.32).toFixed(2));
      if (p.confidence >= 0.8) p.action = "auto";
    }
  }

  return profiles;
}
