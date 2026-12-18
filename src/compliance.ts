// SPDX-License-Identifier: AGPL-3.0-only
import { IDENTIFIER_CONCEPTS, type Handling, type Regime } from "./identifiers.js";

/**
 * Compliance profiles. Every identifier in the catalogue is always detected; a profile adds the
 * stricter handling its regime asks for and turns on detectors that are too broad to run by default:
 *
 *   HIPAA    Safe Harbor: every date tied to a person is cut to the year (dates in columns and in
 *            free text), ages over 89 become "90+", ZIP codes keep only their first 3 digits.
 *   GDPR / UK_GDPR / CCPA   online identifiers: UUID-shaped cookie / session / device ids are pseudonymised.
 *   PCI_DSS  card numbers, expiry dates and security codes are suppressed, not swapped, so the vault
 *            never holds a real card number (it stays out of PCI scope).
 *   Others   reporting: findings are tagged with the regime in reports and audit logs.
 *
 * Profiles are process-wide (an administrator setting): SWAPARANG_COMPLIANCE=HIPAA,GDPR, or setComplianceProfiles().
 */

export interface ComplianceProfile {
  id: Regime;
  name: string;
  jurisdiction: string;
  summary: string;
  handling: Record<string, Handling>;
}

export const PROFILES: Record<Regime, ComplianceProfile> = {
  HIPAA: { id: "HIPAA", name: "HIPAA Safe Harbor", jurisdiction: "United States (health)", summary: "18 identifier categories; dates cut to the year, ages over 89 grouped, ZIP codes truncated", handling: { Date: "generalise", DateOfBirth: "generalise", ClinicalDate: "generalise" } },
  GDPR: { id: "GDPR", name: "EU GDPR", jurisdiction: "European Union / EEA", summary: "Personal data incl. online identifiers; Article 9 special categories suppressed", handling: { SpecialCategory: "suppress", OnlineId: "replace" } },
  UK_GDPR: { id: "UK_GDPR", name: "UK GDPR / DPA 2018", jurisdiction: "United Kingdom", summary: "As GDPR, plus NINO and NHS numbers", handling: { SpecialCategory: "suppress", OnlineId: "replace" } },
  CCPA: { id: "CCPA", name: "CCPA / CPRA", jurisdiction: "California, United States", summary: "Personal information incl. online and device identifiers", handling: { OnlineId: "replace" } },
  PCI_DSS: { id: "PCI_DSS", name: "PCI DSS v4", jurisdiction: "Payment card industry", summary: "Card numbers, expiry and security codes suppressed (never stored in the vault)", handling: { CardNumber: "suppress", CardExpiry: "suppress", CardSecurityCode: "suppress" } },
  DPDP: { id: "DPDP", name: "DPDP Act 2023", jurisdiction: "India", summary: "Digital personal data incl. Aadhaar, PAN, voter ID, ABHA", handling: {} },
  LGPD: { id: "LGPD", name: "LGPD", jurisdiction: "Brazil", summary: "Personal data incl. CPF / CNPJ; sensitive data suppressed", handling: { SpecialCategory: "suppress" } },
  PIPEDA: { id: "PIPEDA", name: "PIPEDA", jurisdiction: "Canada", summary: "Personal information incl. SIN and health card numbers", handling: {} },
  APPI: { id: "APPI", name: "APPI", jurisdiction: "Japan", summary: "Personal information incl. My Number", handling: {} },
  PIPL: { id: "PIPL", name: "PIPL", jurisdiction: "China", summary: "Personal information incl. resident ID; sensitive data suppressed", handling: { SpecialCategory: "suppress" } },
  PIPA: { id: "PIPA", name: "PIPA", jurisdiction: "South Korea", summary: "Personal information incl. resident registration number", handling: {} },
  PDPA_SG: { id: "PDPA_SG", name: "PDPA", jurisdiction: "Singapore", summary: "Personal data incl. NRIC / FIN", handling: {} },
  POPIA: { id: "POPIA", name: "POPIA", jurisdiction: "South Africa", summary: "Personal information incl. SA ID; special personal information suppressed", handling: { SpecialCategory: "suppress" } },
  AU_PRIVACY: { id: "AU_PRIVACY", name: "Privacy Act 1988 (APPs)", jurisdiction: "Australia", summary: "Personal information incl. TFN and Medicare numbers", handling: {} },
  UAE_PDPL: { id: "UAE_PDPL", name: "UAE PDPL", jurisdiction: "United Arab Emirates", summary: "Personal data incl. Emirates ID", handling: {} }
};

export const REGIMES = Object.keys(PROFILES) as Regime[];

const ALL: Regime[] = REGIMES.filter((r) => r !== "PCI_DSS");

/** Regimes for the base ontology concepts (the catalogue entries carry their own) */
const BASE_REGIMES: Record<string, Regime[]> = {
  PersonName: ALL, Email: ALL, Phone: ALL, StreetAddress: ALL, City: ["HIPAA", "GDPR", "UK_GDPR", "CCPA"], Postcode: ALL,
  DateOfBirth: ALL, Date: ["HIPAA"], Passport: ALL, BankAccount: ALL, CardNumber: [...ALL, "PCI_DSS"], IBAN: ["GDPR", "UK_GDPR"],
  HealthDetail: ["HIPAA", "GDPR", "UK_GDPR", "LGPD", "PIPL", "POPIA", "DPDP"],
  SSN: ["HIPAA", "CCPA"], HealthId: ["HIPAA", "GDPR", "UK_GDPR", "DPDP", "AU_PRIVACY", "PIPEDA"], Diagnosis: ["HIPAA", "GDPR", "UK_GDPR", "LGPD", "PIPL", "POPIA", "DPDP"],
  Url: ["HIPAA", "GDPR", "UK_GDPR", "CCPA"], IpAddress: ["HIPAA", "GDPR", "UK_GDPR", "CCPA", "PIPL"], Username: ["GDPR", "UK_GDPR", "CCPA"],
  Salary: ["GDPR", "UK_GDPR", "CCPA", "DPDP"], CustomerId: ["GDPR", "UK_GDPR", "CCPA", "HIPAA"], EmployeeId: ["GDPR", "UK_GDPR", "CCPA"],
  VehicleNumber: ["HIPAA", "DPDP", "GDPR"], PAN: ["DPDP"], Aadhaar: ["DPDP"], GSTIN: ["DPDP"], IFSC: ["DPDP"], UPI: ["DPDP"], QuasiIdentifier: ALL
};

/** HIPAA Safe Harbor §164.514(b)(2) categories, for reports */
const HIPAA_CATEGORY: Record<string, string> = {
  PersonName: "1 Names", StreetAddress: "2 Geographic subdivisions", City: "2 Geographic subdivisions", Postcode: "2 Geographic subdivisions",
  DateOfBirth: "3 Dates", ClinicalDate: "3 Dates", Date: "3 Dates", AgeOver89: "3 Dates", Phone: "4/5 Telephone and fax numbers", Email: "6 Email addresses",
  SSN: "7 Social Security numbers", US_ITIN: "7 Social Security numbers", HealthId: "8 Medical record numbers", IN_ABHA: "8 Medical record numbers", UK_NHS: "8 Medical record numbers",
  HealthPlanId: "9 Health plan beneficiary numbers", US_MBI: "9 Health plan beneficiary numbers", AU_MEDICARE: "9 Health plan beneficiary numbers",
  BankAccount: "10 Account numbers", CardNumber: "10 Account numbers", IBAN: "10 Account numbers", LicenseNumber: "11 Certificate / licence numbers",
  VIN: "12 Vehicle identifiers", VehicleNumber: "12 Vehicle identifiers", DeviceId: "13 Device identifiers", Url: "14 URLs", IpAddress: "15 IP addresses",
  SpecialCategory: "16 Biometric identifiers", CustomerId: "18 Other unique identifiers", QuasiIdentifier: "18 Other unique identifiers", OnlineId: "18 Other unique identifiers"
};

const CATALOGUE = new Map(IDENTIFIER_CONCEPTS.map((c) => [c.concept, c]));

export function regimesFor(concept: string): Regime[] {
  return CATALOGUE.get(concept)?.regimes ?? BASE_REGIMES[concept] ?? [];
}

export function labelFor(concept: string): string {
  return CATALOGUE.get(concept)?.label ?? concept.replace(/([a-z])([A-Z])/g, "$1 $2");
}

// ------------------------------------------------------------------ active profiles

let active = new Set<Regime>();

export function parseProfiles(input: string | string[] | undefined): Regime[] {
  const list = (Array.isArray(input) ? input : (input ?? "").split(/[,\s]+/)).map((s) => s.trim().toUpperCase().replace(/[- ]/g, "_")).filter(Boolean);
  const alias: Record<string, Regime> = { PCI: "PCI_DSS", UKGDPR: "UK_GDPR", CPRA: "CCPA", PDPA: "PDPA_SG", APP: "AU_PRIVACY", APPS: "AU_PRIVACY", PDPL: "UAE_PDPL" };
  const out: Regime[] = [];
  for (const raw of list) {
    const id = (alias[raw] ?? raw) as Regime;
    if (!PROFILES[id]) throw new Error(`Unknown compliance profile "${raw}". Known: ${REGIMES.join(", ")}`);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

export function setComplianceProfiles(ids: string | string[]): Regime[] {
  active = new Set(parseProfiles(ids));
  return [...active];
}

export function activeProfiles(): Regime[] {
  return [...active];
}

/** True when a profile-gated detector should run */
export function profileEnabled(profiles?: string[]): boolean {
  return !profiles || profiles.some((p) => active.has(p as Regime));
}

const STRICTNESS: Record<Handling, number> = { passthrough: 0, replace: 1, "in-place": 1, generalise: 2, suppress: 3 };

let healthKept = false;
/** An admin may let health details through ("Keep" on the Rules page) */
export const setHealthKept = (keep: boolean): void => void (healthKept = keep);

/** The strictest handling any active profile asks for (never loosens the base handling) */
export function effectiveHandling(concept: string, base: Handling): Handling {
  let out: Handling = healthKept && (concept === "Diagnosis" || concept === "HealthDetail") ? "passthrough" : base;
  for (const id of active) {
    const h = PROFILES[id].handling[concept];
    if (h && STRICTNESS[h] > STRICTNESS[out]) out = h;
  }
  return out;
}

// ------------------------------------------------------------------ reports

export interface ComplianceSummary {
  profiles: Regime[];
  totalValues: number;
  byIdentifier: Array<{ concept: string; label: string; count: number; regimes: Regime[] }>;
  byRegime: Record<string, { values: number; identifierTypes: string[] }>;
  hipaaCategories?: Record<string, number>;
}

/** Value-free summary of what was found, by identifier type and by regime */
export function summarise(counts: Record<string, number>, profiles: Regime[] = activeProfiles()): ComplianceSummary {
  const byIdentifier = Object.entries(counts)
    .filter(([, n]) => n > 0)
    .map(([concept, count]) => ({ concept, label: labelFor(concept), count, regimes: regimesFor(concept) }))
    .sort((a, b) => b.count - a.count);
  const byRegime: ComplianceSummary["byRegime"] = {};
  const wanted = profiles.length ? profiles : REGIMES;
  for (const row of byIdentifier) {
    for (const r of row.regimes) {
      if (!wanted.includes(r)) continue;
      byRegime[r] ??= { values: 0, identifierTypes: [] };
      byRegime[r].values += row.count;
      byRegime[r].identifierTypes.push(row.label);
    }
  }
  const out: ComplianceSummary = { profiles, totalValues: byIdentifier.reduce((s, r) => s + r.count, 0), byIdentifier, byRegime };
  if (wanted.includes("HIPAA")) {
    out.hipaaCategories = {};
    for (const row of byIdentifier) {
      const cat = HIPAA_CATEGORY[row.concept];
      if (cat) out.hipaaCategories[cat] = (out.hipaaCategories[cat] ?? 0) + row.count;
    }
  }
  return out;
}

// SWAPARANG_COMPLIANCE is read once at load; an invalid value fails loudly rather than running unprotected
if (process.env.SWAPARANG_COMPLIANCE) setComplianceProfiles(process.env.SWAPARANG_COMPLIANCE);
