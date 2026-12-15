// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Value-free evaluation on YOUR OWN (real) data. Nothing is printed or saved except aggregate numbers:
 * no rows, names, questions, payloads or answers. Everything runs on this machine; the LLM only sees
 * cloaked text, and with --provider lmstudio it is a local model too.
 *
 *   npx tsx scripts/run-private-eval.ts --data "C:\path\bank.xlsx"
 *   npx tsx scripts/run-private-eval.ts --data bank.csv --secondary txns.csv --provider lmstudio --questions 20
 *
 * It builds lookup questions from your rows locally ("What is the <column> of <person>?" and the
 * possessive "<person>'s <column>"), so the expected answer is known without anyone writing a golden
 * set, then scores every variant:
 *   - leaking runs:        server's own check for real vault values in the outbound payload
 *   - name kept in question: a part of the real name survived cloaking of the question
 *   - retrieval:           the person's row was among the rows sent to the model
 *   - answer:              the expected value is in the restored answer (needs a real LLM)
 * Options: --name-column, --columns a,b (attributes to ask about), --max-rows 2000, --show-columns
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_RULES } from "../src/guardrails.js";
import { ingestAnyInput } from "../src/formats.js";
import { createApp } from "../src/server.js";
import type { SheetTable } from "../src/types.js";

const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const dataPath = arg("data");
if (!dataPath) {
  console.error('Usage: npx tsx scripts/run-private-eval.ts --data "<file.csv|xlsx|json>" [--secondary <file>] [--provider lmstudio]');
  process.exit(1);
}
const providerKind = arg("provider", "mock")!;
const model = arg("model", providerKind === "lmstudio" ? "google/gemma-4-e4b" : "swaparang-echo-sim-v1")!;
const nQuestions = Number(arg("questions", "15"));
const maxRows = Number(arg("max-rows", "2000"));
const variants = arg("variants", "v1,v2,v3")!.split(",") as Array<"v1" | "v2" | "v3">;
const showColumns = process.argv.includes("--show-columns");

async function load(file: string): Promise<SheetTable[]> {
  const isBinary = /\.(xlsx|xlsm)$/i.test(file);
  return ingestAnyInput(isBinary ? fs.readFileSync(file) : fs.readFileSync(file, "utf8"), path.basename(file));
}

const tables = await load(dataPath);
if (arg("secondary")) tables.push(...(await load(arg("secondary")!)));
const main = tables[0];
if (!main || main.rows.length === 0) throw new Error("No rows found in the primary sheet.");
if (main.rows.length > maxRows) main.rows = main.rows.slice(0, maxRows);

const str = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim());
const PII_HEADER = /mail|phone|mobile|contact|pan\b|aadhaar|aadhar|passport|account|acct|iban|ifsc|card|dob|birth|address|street|pin|postcode|zip|ssn|tax|gst|salary|income|balance|amount|id$|number|no\.?$/i;

// Person-name column: by header, else the column whose values look most like "First Last"
function findNameColumn(t: SheetTable): string | undefined {
  const forced = arg("name-column");
  if (forced) return t.headers.find((h) => h.toLowerCase() === forced.toLowerCase());
  const byHeader = t.headers.find((h) => /(full|customer|client|account\s*holder|holder|borrower|applicant)?\s*name$/i.test(h.trim()) && !/company|bank|branch|product|merchant|nominee|father|mother|spouse/i.test(h));
  if (byHeader) return byHeader;
  let best: string | undefined;
  let bestScore = 0;
  for (const h of t.headers) {
    const vals = t.rows.slice(0, 200).map((r) => str(r[h])).filter(Boolean);
    const score = vals.filter((v) => /^[A-Z][a-z]+(?:\s+[A-Z][a-z.]+){1,3}$/.test(v)).length / Math.max(1, vals.length);
    if (score > bestScore) [best, bestScore] = [h, score];
  }
  return bestScore >= 0.6 ? best : undefined;
}

// Attributes worth asking about: categorical, short, not PII-like
function findAttributeColumns(t: SheetTable, nameCol: string): string[] {
  const forced = arg("columns");
  if (forced) return forced.split(",").map((c) => t.headers.find((h) => h.toLowerCase() === c.trim().toLowerCase())).filter((h): h is string => !!h);
  return t.headers.filter((h) => {
    if (h === nameCol || PII_HEADER.test(h)) return false;
    const vals = t.rows.map((r) => str(r[h])).filter(Boolean);
    if (vals.length < t.rows.length * 0.8) return false;
    const distinct = new Set(vals.map((v) => v.toLowerCase())).size;
    const maxLen = Math.max(...vals.map((v) => v.length));
    return distinct >= 2 && distinct <= Math.max(3, Math.min(25, t.rows.length / 3)) && maxLen <= 24;
  });
}

const nameCol = findNameColumn(main);
if (!nameCol) throw new Error("Couldn't find a person-name column. Pass --name-column <header>.");
const attrCols = findAttributeColumns(main, nameCol);
if (attrCols.length === 0) throw new Error("No categorical columns to ask about. Pass --columns a,b.");

// Deterministic sample of rows whose name is unique (so the expected answer is unambiguous)
const nameCounts = new Map<string, number>();
for (const r of main.rows) nameCounts.set(str(r[nameCol]).toLowerCase(), (nameCounts.get(str(r[nameCol]).toLowerCase()) ?? 0) + 1);
const candidates = main.rows.map((r, i) => ({ r, i })).filter(({ r }) => str(r[nameCol]).split(/\s+/).length >= 2 && nameCounts.get(str(r[nameCol]).toLowerCase()) === 1);
let seed = 7;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const picked = [...candidates].sort(() => rand() - 0.5).slice(0, nQuestions);
const questions = picked.flatMap(({ r, i }, k) => {
  const attr = attrCols[k % attrCols.length];
  const name = str(r[nameCol]);
  const expected = str(r[attr]);
  return [
    { form: "plain", text: `What is the ${attr} of ${name}?`, name, expected, row: i + 1 },
    { form: "possessive", text: `What is ${name}'s ${attr}?`, name, expected, row: i + 1 }
  ];
});

const norm = (s: string) => s.toLowerCase().replace(/(?<=\d)[,\s](?=\d)/g, "");
const stats: Record<string, any> = {};

for (const variant of variants) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swaparang-private-"));
  const guardFile = path.join(dir, "guardrails.json");
  fs.writeFileSync(guardFile, JSON.stringify({ version: 2, rules: DEFAULT_RULES.map((r) => (r.detector === "llm_injection" ? { ...r, enabled: false } : r)), userRules: {} }));
  const { app } = createApp({ auth: "off", salt: `private-${Date.now()}`, guardrailsPath: guardFile, usersPath: null });
  const server = app.listen(0);
  const port = (server.address() as { port: number }).port;
  const provider = providerKind === "mock" ? { provider: "mock", model } : { provider: providerKind, model, temperature: 0, maxTokens: 400 };
  const s = { plain: { n: 0, retrieved: 0, answered: 0 }, possessive: { n: 0, retrieved: 0, answered: 0 }, leakingRuns: 0, unvaultedRuns: 0, unvaultedConcepts: {} as Record<string, number>, nameKept: 0, errors: 0, blocked: 0, latencies: [] as number[], restore: [] as number[], classification: {} as Record<string, number>, columns: [] as string[] };
  try {
    for (const q of questions) {
      const t0 = Date.now();
      const res = await fetch(`http://127.0.0.1:${port}/api/${variant}/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: q.text, tables, provider })
      });
      const j = (await res.json().catch(() => ({}))) as Record<string, any>;
      s.latencies.push(Date.now() - t0);
      if (res.status === 422) {
        s.blocked++;
        continue;
      }
      if (!res.ok) {
        s.errors++;
        continue;
      }
      const t = j.trace;
      const wire = JSON.stringify(t.outboundPayload?.body ?? t.outboundPayload ?? "");
      const bucket = s[q.form as "plain" | "possessive"];
      bucket.n++;
      if (wire.includes(`[R${q.row}]`) || wire.includes(`[S1!R${q.row}]`)) bucket.retrieved++;
      if (q.expected && norm(String(t.restoredResponse ?? "")).includes(norm(q.expected))) bucket.answered++;
      if ((t.metrics?.privacy?.realValuesOnWire ?? 0) > 0) s.leakingRuns++;
      if ((t.metrics?.privacy?.unvaultedPiiShapes ?? 0) > 0) s.unvaultedRuns++;
      for (const c of t.metrics?.privacy?.unvaultedConcepts ?? []) s.unvaultedConcepts[c] = (s.unvaultedConcepts[c] ?? 0) + 1;
      const cq = String(t.cloakedQuery ?? "");
      if (q.name.split(/\s+/).some((part) => part.length >= 3 && new RegExp(`(?<![A-Za-z])${part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z])`, "i").test(cq))) s.nameKept++;
      if (typeof t.metrics?.restore?.restoreRate === "number") s.restore.push(t.metrics.restore.restoreRate);
      if (s.columns.length === 0) {
        for (const c of t.columns ?? []) s.classification[`${c.concept}/${c.handling}`] = (s.classification[`${c.concept}/${c.handling}`] ?? 0) + 1;
        s.columns = (t.columns ?? []).map((c: any) => `${c.name}: ${c.concept} (${c.handling}, conf ${c.confidence})`);
      }
    }
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  stats[variant] = s;
}

const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "–");
const median = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : 0);
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const out: string[] = [];
out.push(`# Private eval (value-free) · ${providerKind} (${model})`, "");
out.push(`Rows: ${main.rows.length} in primary sheet${tables.length > 1 ? `, ${tables.length - 1} more sheet(s)` : ""} · questions: ${questions.length} (${questions.length / 2} plain + ${questions.length / 2} possessive) · attribute columns: ${attrCols.length}`, "");
out.push("| Metric | " + variants.join(" | ") + " |", "|---|" + variants.map(() => "---").join("|") + "|");
const row = (label: string, f: (s: any) => string) => out.push(`| ${label} | ${variants.map((v) => f(stats[v])).join(" | ")} |`);
row("Runs with real values on the wire", (s) => `${s.leakingRuns}`);
row("Runs with PII-shaped text the vault did not cloak (review)", (s) => `${s.unvaultedRuns}${Object.keys(s.unvaultedConcepts).length ? " (" + Object.entries(s.unvaultedConcepts).map(([k, v]) => k + " ×" + v).join(", ") + ")" : ""}`);
row("Questions where part of the real name survived cloaking", (s) => `${s.nameKept}`);
row("Retrieval, plain name", (s) => pct(s.plain.retrieved, s.plain.n));
row("Retrieval, possessive (name's)", (s) => pct(s.possessive.retrieved, s.possessive.n));
if (providerKind !== "mock") {
  row("Answer correct, plain", (s) => pct(s.plain.answered, s.plain.n));
  row("Answer correct, possessive", (s) => pct(s.possessive.answered, s.possessive.n));
}
row("Restore rate", (s) => (mean(s.restore) === null ? "–" : `${Math.round(mean(s.restore)! * 100)}%`));
row("Median latency", (s) => `${median(s.latencies)} ms`);
row("Blocked / errors", (s) => `${s.blocked} / ${s.errors}`);
out.push("", "Column handling (concept/handling: count): " + Object.entries(stats[variants[0]].classification).map(([k, v]) => `${k}: ${v}`).join(", "));
if (showColumns) out.push("", "Columns:", ...stats[variants[0]].columns.map((c: string) => `- ${c}`));
console.log(out.join("\n"));
