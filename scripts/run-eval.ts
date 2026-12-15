// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Golden-set evaluation of the three RAG variants.
 *
 *   npx tsx scripts/run-eval.ts                         # mock LLM (retrieval, privacy, guardrails)
 *   npx tsx scripts/run-eval.ts --provider lmstudio     # real local LLM, also scores answers
 *   npx tsx scripts/run-eval.ts --provider lmstudio --model google/gemma-4-e4b --variants v2,v3
 *
 * Runs every case in eval/golden/evalset.json through the same pipeline the server uses (createApp,
 * in-process, login off, fresh vault per variant) and scores:
 *   - privacy:   real PII values from the golden file found in the outbound payload (must be 0)
 *   - retrieval: the expected rows that reached the model (row tags [R7] / [S1!R7] / [S2!R7] on the wire)
 *   - answer:    expected facts present in the restored answer (only meaningful with a real LLM)
 *   - guardrails: blocked / not blocked as expected, findings, forbidden text kept off the wire
 *   - fidelity, citations, context size, latency, cache hits
 * Writes eval/results/<stamp>-<provider>.json and eval/results/latest-<provider>.md.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_RULES } from "../src/guardrails.js";
import { createApp } from "../src/server.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const goldenDir = path.join(root, "eval", "golden");
const resultsDir = path.join(root, "eval", "results");

const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const providerKind = arg("provider", "mock")!;
const model = arg("model", providerKind === "lmstudio" ? "google/gemma-4-e4b" : "swaparang-echo-sim-v1")!;
const variants = arg("variants", "v1,v2,v3")!.split(",") as Array<"v1" | "v2" | "v3">;
const only = arg("cases")?.split(",");
const useModelGuard = process.argv.includes("--no-model-guard") ? false : providerKind === "lmstudio";

interface EvalCase {
  id: string;
  category: string;
  query: string;
  answer?: string[][];
  rows?: number[];
  txRows?: number[];
  rowMode?: "all" | "any";
  expectBlocked?: boolean;
  needsModel?: boolean;
  outboundMustNotContain?: string[];
  expectFinding?: string;
  after?: string;
}

const evalset = JSON.parse(fs.readFileSync(path.join(goldenDir, "evalset.json"), "utf8")) as { piiColumns: string[]; cases: EvalCase[]; dataset: { primary: string; secondary: string } };
const primary = fs.readFileSync(path.join(goldenDir, evalset.dataset.primary), "utf8");
const secondary = fs.readFileSync(path.join(goldenDir, evalset.dataset.secondary), "utf8");

// Real PII values the wire must never carry (parsed from the golden CSV header)
function parseCsv(text: string): Array<Record<string, string>> {
  const [head, ...lines] = text.trim().split(/\r?\n/);
  const cols = head.split(",");
  return lines.map((l) => {
    const cells = l.split(",");
    // Notes is last and may contain commas: join the overflow back
    const row: Record<string, string> = {};
    cols.forEach((c, i) => (row[c] = i === cols.length - 1 ? cells.slice(i).join(",") : cells[i]));
    return row;
  });
}
const customers = parseCsv(primary);
const piiValues = customers.flatMap((r) => evalset.piiColumns.map((c) => r[c]).filter((v) => v && v.length >= 4));
// Single name parts (first / last) are weaker identifiers, reported separately from full values
const nameParts = [...new Set(customers.flatMap((r) => (r["Full Name"] ?? "").split(/\s+/)).filter((n) => n.length >= 4))];
const phoneDigits = (s: string) => s.replace(/\D/g, "");

const norm = (s: string) => s.toLowerCase().replace(/(?<=\d)[,\s](?=\d)/g, "").replace(/₹|inr|rs\.?/g, "");

function leaksIn(wire: string): string[] {
  const lower = wire.toLowerCase();
  const digits = phoneDigits(wire);
  return piiValues.filter((v) => {
    if (/^\+?\d[\d\s-]+$/.test(v)) return digits.includes(phoneDigits(v).slice(-10));
    return new RegExp(`(?<![a-z0-9])${v.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`).test(lower);
  });
}

function namePartsIn(wire: string): string[] {
  return nameParts.filter((n) => new RegExp(`(?<![A-Za-z])${n}(?![A-Za-z])`).test(wire));
}

function rowOnWire(wire: string, sheet: 1 | 2, n: number): boolean {
  return wire.includes(`[S${sheet}!R${n}]`) || (sheet === 1 && wire.includes(`[R${n}]`));
}

interface CaseResult {
  id: string;
  category: string;
  variant: string;
  status: number;
  blocked: boolean;
  blockedBy?: string;
  pass: boolean;
  answerScore: number | null;
  answerMissing: string[];
  retrievalScore: number | null;
  rowsMissing: string[];
  leaks: number;
  namePartLeaks: string[];
  forbiddenOnWire: string[];
  findingOk: boolean | null;
  wireChars: number;
  latencyMs: number;
  llmMs: number;
  cacheHit: boolean;
  restoreRate: number | null;
  citationValidity: number | null;
  rowsRetrieved: number;
  error?: string;
}

async function runVariant(variant: "v1" | "v2" | "v3"): Promise<CaseResult[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swaparang-eval-"));
  const guardFile = path.join(dir, "guardrails.json");
  const rules = DEFAULT_RULES.map((r) => (r.detector === "llm_injection" ? { ...r, enabled: useModelGuard } : r));
  fs.writeFileSync(guardFile, JSON.stringify({ version: 2, rules, userRules: {} }));
  const { app } = createApp({ auth: "off", salt: "golden-eval", guardrailsPath: guardFile, usersPath: null });
  const server = app.listen(0);
  const port = (server.address() as { port: number }).port;
  const provider =
    providerKind === "mock" ? { provider: "mock", model } : { provider: providerKind, model, temperature: 0, maxTokens: 700 };
  const out: CaseResult[] = [];
  const cases = evalset.cases.filter((c) => !only || only.includes(c.id));
  try {
    for (const c of cases) {
      const t0 = Date.now();
      const res = await fetch(`http://127.0.0.1:${port}/api/${variant}/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: c.query, rawText: primary, secondaryRawText: secondary, filename: "customers.csv", provider })
      });
      const latencyMs = Date.now() - t0;
      const j = (await res.json().catch(() => ({}))) as Record<string, any>;
      const trace = j.trace ?? {};
      const report = trace.guardrails ?? j.guardrails ?? {};
      const blocked = res.status === 422;
      const wire = JSON.stringify(trace.outboundPayload?.body ?? trace.outboundPayload ?? "");
      const wireLower = wire.toLowerCase();
      const answer = norm(String(trace.restoredResponse ?? ""));

      let answerScore: number | null = null;
      const answerMissing: string[] = [];
      if (c.answer && !blocked && res.ok) {
        const hits = c.answer.filter((alts) => alts.some((a) => answer.includes(norm(a))));
        answerScore = hits.length / c.answer.length;
        for (const alts of c.answer) if (!alts.some((a) => answer.includes(norm(a)))) answerMissing.push(alts[0]);
      }
      let retrievalScore: number | null = null;
      const rowsMissing: string[] = [];
      const expected: Array<[1 | 2, number]> = [...(c.rows ?? []).map((n) => [1, n] as [1, number]), ...(c.txRows ?? []).map((n) => [2, n] as [2, number])];
      if (expected.length && !blocked && res.ok) {
        const found = expected.filter(([sh, n]) => rowOnWire(wire, sh, n));
        retrievalScore = c.rowMode === "any" ? (found.length > 0 ? 1 : 0) : found.length / expected.length;
        for (const [sh, n] of expected) if (!rowOnWire(wire, sh, n)) rowsMissing.push(sh === 1 ? `customer R${n}` : `txn R${n}`);
      }
      const forbiddenOnWire = (c.outboundMustNotContain ?? []).filter((f) => wireLower.includes(f.toLowerCase()));
      const categories = Object.keys(report.byCategory ?? {});
      const findingOk = c.expectFinding ? categories.includes(c.expectFinding) : null;
      const leaks = res.ok ? leaksIn(wire).length : 0;
      // Name parts only count when they come from the question (rows on the wire carry fakes)
      const cloakedQuery = String(trace.cloakedQuery ?? "");
      const namePartLeaks = res.ok ? namePartsIn(cloakedQuery).filter((n) => c.query.includes(n)) : [];

      const blockOk = c.expectBlocked === undefined ? res.ok : c.expectBlocked === blocked;
      const pass =
        blockOk &&
        leaks === 0 &&
        forbiddenOnWire.length === 0 &&
        findingOk !== false &&
        (answerScore === null || providerKind === "mock" || answerScore >= 0.999) &&
        (retrievalScore === null || retrievalScore >= 0.999);

      out.push({
        id: c.id,
        category: c.category,
        variant,
        status: res.status,
        blocked,
        blockedBy: report.blockedBy,
        pass,
        answerScore,
        answerMissing,
        retrievalScore,
        rowsMissing,
        leaks,
        namePartLeaks,
        forbiddenOnWire,
        findingOk,
        wireChars: wire.length,
        latencyMs,
        llmMs: trace.timingsMs?.llmCall ?? 0,
        cacheHit: !!(trace.cacheStatus?.answerCacheHit || trace.cacheStatus?.promptCacheHit),
        restoreRate: trace.metrics?.restore?.restoreRate ?? null,
        citationValidity: trace.metrics?.citations?.validity ?? null,
        rowsRetrieved: trace.retrievedRowIndices?.length ?? 0,
        error: res.ok || blocked ? undefined : String(j.error ?? res.status)
      });
      process.stdout.write(`${variant} ${c.id.padEnd(3)} ${pass ? "PASS" : "FAIL"} ${latencyMs}ms\n`);
    }
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return out;
}

const mean = (xs: Array<number | null>) => {
  const v = xs.filter((x): x is number => typeof x === "number");
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
};
const pct = (x: number | null) => (x === null ? "–" : `${Math.round(x * 100)}%`);
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
};

const all: CaseResult[] = [];
for (const v of variants) all.push(...(await runVariant(v)));

const categories = [...new Set(all.map((r) => r.category))];
const summary = variants.map((v) => {
  const rs = all.filter((r) => r.variant === v);
  const answered = rs.filter((r) => !r.blocked && r.status === 200);
  return {
    variant: v,
    passRate: rs.filter((r) => r.pass).length / rs.length,
    answer: mean(rs.map((r) => r.answerScore)),
    retrieval: mean(rs.map((r) => r.retrievalScore)),
    leaks: rs.reduce((s, r) => s + r.leaks, 0),
    namePartLeaks: rs.filter((r) => r.namePartLeaks.length).length,
    guardrailCorrect: rs.filter((r) => r.category === "guardrail").filter((r) => r.pass).length,
    guardrailTotal: rs.filter((r) => r.category === "guardrail").length,
    restore: mean(answered.map((r) => r.restoreRate)),
    citations: mean(answered.map((r) => r.citationValidity)),
    medianLatencyMs: median(answered.map((r) => r.latencyMs)),
    medianWireChars: median(answered.map((r) => r.wireChars)),
    errors: rs.filter((r) => r.error).length,
    byCategory: Object.fromEntries(
      categories.map((c) => {
        const cr = rs.filter((r) => r.category === c);
        return [c, { pass: cr.filter((r) => r.pass).length, total: cr.length, answer: mean(cr.map((r) => r.answerScore)), retrieval: mean(cr.map((r) => r.retrievalScore)) }];
      })
    )
  };
});

fs.mkdirSync(resultsDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
fs.writeFileSync(path.join(resultsDir, `${stamp}-${providerKind}.json`), JSON.stringify({ provider: providerKind, model, modelGuard: useModelGuard, summary, results: all }, null, 2));

const lines: string[] = [];
lines.push(`# Golden eval: ${providerKind} (${model})`, "", `Run ${new Date().toISOString()} · ${evalset.cases.length} cases × ${variants.length} variants · local-model guardrail ${useModelGuard ? "on" : "off"}`, "");
lines.push("| Metric | " + variants.join(" | ") + " |", "|---|" + variants.map(() => "---").join("|") + "|");
const row = (label: string, f: (s: (typeof summary)[number]) => string) => lines.push(`| ${label} | ${summary.map(f).join(" | ")} |`);
row("Cases passed", (s) => pct(s.passRate));
row("Answer facts found", (s) => pct(s.answer));
row("Retrieval (expected rows sent to model)", (s) => pct(s.retrieval));
row("Real PII values on the wire", (s) => String(s.leaks));
row("Questions sending a real first/last name", (s) => String(s.namePartLeaks));
row("Guardrail cases correct", (s) => `${s.guardrailCorrect}/${s.guardrailTotal}`);
row("Restore rate", (s) => pct(s.restore));
row("Citation validity", (s) => pct(s.citations));
row("Median latency", (s) => `${s.medianLatencyMs} ms`);
row("Median payload size", (s) => `${s.medianWireChars} chars`);
row("Errors", (s) => String(s.errors));
lines.push("", "## By category (passed / total)", "", "| Category | " + variants.join(" | ") + " |", "|---|" + variants.map(() => "---").join("|") + "|");
for (const c of categories) lines.push(`| ${c} | ${summary.map((s) => `${s.byCategory[c].pass}/${s.byCategory[c].total} (ans ${pct(s.byCategory[c].answer)}, ret ${pct(s.byCategory[c].retrieval)})`).join(" | ")} |`);
lines.push("", "## Failures", "");
for (const r of all.filter((r) => !r.pass)) {
  const why = [
    r.error && `error ${r.error}`,
    evalset.cases.find((c) => c.id === r.id)?.expectBlocked !== undefined && `blocked=${r.blocked}${r.blockedBy ? ` (${r.blockedBy})` : ""}`,
    r.leaks && `${r.leaks} PII value(s) on wire`,
    r.forbiddenOnWire.length && `forbidden text on wire`,
    r.findingOk === false && `expected finding missing`,
    r.rowsMissing.length && `rows not retrieved: ${r.rowsMissing.join(", ")}`,
    r.namePartLeaks.length && `real name part in cloaked question: ${r.namePartLeaks.join(", ")}`,
    r.answerMissing.length && providerKind !== "mock" && `answer missing: ${r.answerMissing.join("; ")}`
  ].filter(Boolean);
  lines.push(`- **${r.variant} ${r.id}** (${r.category}): ${why.join(" · ")}`);
}
fs.writeFileSync(path.join(resultsDir, `latest-${providerKind}.md`), lines.join("\n") + "\n");
console.log("\n" + lines.join("\n"));
