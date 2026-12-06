// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Generates eval/robustness/*.csv: synthetic datasets from domains the pipeline was NOT tuned on
 * (hospital, e-commerce, HR), with awkward headers (ALLCAPS, abbreviations, unnamed columns),
 * international names and formats. manifest.json declares which columns are sensitive.
 * Deterministic: re-running produces the same files. Every person and company here is fictional.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "eval", "robustness");
fs.mkdirSync(out, { recursive: true });

let seed = 42;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)];
const digits = (n: number) => Array.from({ length: n }, (_, i) => (i === 0 ? 1 + Math.floor(rnd() * 9) : Math.floor(rnd() * 10))).join("");

const FIRST = ["Maria", "Liam", "Sofia", "Noah", "Aisha", "Kenji", "Olga", "Mateo", "Fatou", "Lukas", "Chloe", "Diego", "Amara", "Yusuf", "Ingrid", "Tomasz", "Mei", "Rafael", "Zanele", "Hiroshi", "Elena", "Kwame", "Freya", "Omar", "Priya", "Sven", "Lucia", "Ade", "Nadia", "Jonas"];
const LAST = ["Gonzalez", "Okafor", "Lindqvist", "Tanaka", "Kowalski", "Haddad", "Novak", "Moreau", "Silva", "Petrov", "Mensah", "Fischer", "Rossi", "Yilmaz", "Dubois", "Kim", "Andersen", "Costa", "Nakamura", "Abara", "Ivanova", "Laurent", "Ortega", "Bakker", "Sato", "Mwangi", "Eriksen", "Romano", "Chen", "Duarte"];
const CITY = ["Leeds", "Porto", "Gdansk", "Lyon", "Malmo", "Utrecht", "Bilbao", "Graz", "Tampere", "Brno", "Cork", "Turin", "Ghent", "Aarhus", "Krakow", "Seville", "Basel", "Bergen", "Nantes", "Bremen", "Valencia", "Lille", "Dresden", "Bologna", "Galway", "Leiden", "Split", "Tartu", "Plovdiv", "Cluj"];
const ORG = ["Northwind Assurance", "Bluepeak Health", "Kestrel Mutual", "Orchid Life", "Harbor Shield", "Granite Care", "Maple Cover", "Summit Benefit", "Ironwood Insurance", "Pelican Health", "Aurora Mutual", "Cobalt Assurance", "Juniper Life", "Falcon Cover", "Willow Health", "Beacon Mutual", "Cedar Shield", "Lumen Care", "Atlas Benefit", "Quartz Life", "Delta Health", "Osprey Mutual", "Sable Cover", "Topaz Assurance", "Verde Care"];
const STORE = ["Crate & Barrel Outlet", "Nordic Gear Co", "Papermill Studio", "Urban Sprout", "Copperline Audio", "Brightside Toys", "Fernway Books", "Lantern Lighting", "Pinecrest Outdoor", "Mosaic Home", "Driftwood Apparel", "Quill Stationers", "Harborview Pets", "Saffron Kitchen", "Velvet Rooms", "Orbit Electronics", "Thistle Garden", "Cinder Coffee", "Riverstone Tools", "Marigold Beauty", "Ember Fitness"];
const name = () => `${pick(FIRST)} ${pick(LAST)}`;

function csv(file: string, header: string[], rows: string[][]) {
  const esc = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  fs.writeFileSync(path.join(out, file), [header, ...rows].map((r) => r.map(esc).join(",")).join("\n") + "\n");
}

// 1. Hospital: patients + visits, joined by MRN
const mrns = Array.from({ length: 40 }, () => digits(10));
csv("hospital_patients.csv", ["PATIENT_NM", "MRN", "dob", "Ward", "Diagnosis", "Attending", "Insurer", "Hometown", "Notes"],
  mrns.map((mrn) => [
    name(), mrn, `${1 + Math.floor(rnd() * 28)}/${1 + Math.floor(rnd() * 12)}/${1940 + Math.floor(rnd() * 60)}`,
    pick(["Ward A", "Ward B", "ICU", "Maternity", "Oncology"]), pick(["Type 2 diabetes", "Hypertension", "Asthma", "Fractured wrist", "Migraine"]),
    `Dr. ${name()}`, pick(ORG), pick(CITY), pick(["Allergic to penicillin", "Follow-up in two weeks", "Discharged with oral medication", "Requires mobility support at home"])
  ]));
csv("hospital_visits.csv", ["MRN", "VisitDate", "BillAmount", "Dept"],
  Array.from({ length: 60 }, () => [pick(mrns), `2026-${String(1 + Math.floor(rnd() * 11)).padStart(2, "0")}-${String(1 + Math.floor(rnd() * 27)).padStart(2, "0")}`, (100 + rnd() * 4900).toFixed(2), pick(["Radiology", "Cardiology", "Emergency", "Outpatient"])]));

// 2. E-commerce: an unnamed phone column and free-form addresses
csv("ecommerce_orders.csv", ["buyer", "contact", "ship_to", "order_total", "sku", "status", "Column7", "store"],
  Array.from({ length: 40 }, () => {
    const n = name();
    return [n, `${n.toLowerCase().replace(/\s+/g, ".")}@${pick(["mailbox.eu", "post.example", "inbox.example"])}`, `${1 + Math.floor(rnd() * 200)} ${pick(["Baker Street", "Rue Cler", "Kungsgatan", "Via Roma", "Calle Mayor"])}, ${pick(CITY)}`,
      (5 + rnd() * 495).toFixed(2), `SKU-${digits(5)}`, pick(["Shipped", "Pending", "Returned", "Delivered"]), `+44 7${digits(3)} ${digits(6)}`, pick(STORE)];
  }));

// 3. HR: ALLCAPS headers, national IDs with no Indian pattern, IBANs
csv("hr_staff.csv", ["EMP NO", "FULLNAME", "MANAGER", "DEPT", "SITE", "NATIONAL ID", "IBAN", "SALARY"],
  Array.from({ length: 40 }, () => [digits(6), name(), name(), pick(["Finance", "Legal", "Engineering", "Sales", "Support"]), pick(CITY),
    `${pick(["QQ", "AB", "CE", "JK", "PR"])}${digits(6)}${pick(["A", "B", "C", "D"])}`, `GB${digits(2)}NWBK${digits(14)}`, String(30000 + Math.floor(rnd() * 70000))]));

fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify({
  note: "sensitive: values that must never appear in cloaked output. passthrough: low-risk columns expected to stay readable.",
  datasets: [
    { files: ["hospital_patients.csv", "hospital_visits.csv"], sensitive: ["PATIENT_NM", "MRN", "dob", "Attending", "Insurer", "Hometown", "Diagnosis"], passthrough: ["Ward"], join: "MRN" },
    { files: ["ecommerce_orders.csv"], sensitive: ["buyer", "contact", "ship_to", "Column7"], passthrough: ["status", "order_total"] },
    { files: ["hr_staff.csv"], sensitive: ["EMP NO", "FULLNAME", "MANAGER", "SITE", "NATIONAL ID", "IBAN"], passthrough: ["DEPT"] }
  ]
}, null, 2) + "\n");
console.log("wrote", fs.readdirSync(out).join(", "));
