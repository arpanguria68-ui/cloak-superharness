// SPDX-License-Identifier: AGPL-3.0-only
/**
 * How much does a local model help the column classifier? Scores every labelled column of the
 * synthetic fixtures (eval/columns/labels.json) three ways:
 *   rules    the built-in classifier alone
 *   shapes   rules + local model, which sees headers, value shapes and counts for unsure columns
 *   samples  rules + local model, which also sees up to 5 sample values (local endpoint only)
 *
 *   npx tsx scripts/eval-column-classifier.ts                      # rules only
 *   npx tsx scripts/eval-column-classifier.ts --model google/gemma-4-e4b [--base http://localhost:1234/v1]
 *
 * Metrics: sensitive columns confidently protected / only scanned cell by cell / left readable,
 * real values of sensitive columns left after cloaking (must be 0), non-sensitive columns kept readable,
 * type accuracy, and the model's latency. Writes eval/results/latest-columns.md.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SwaparangState } from "../src/cache.js";
import { applyRuleToProfile, SwaparangEngine } from "../src/engine.js";
import { openAiColumnClassifier, uncertainEvidence, verdictsToRules, type ColumnClassifier } from "../src/column-model.js";
import { classifyColumns } from "../src/context.js";
import { ingestAnyInput } from "../src/formats.js";
import { sampleRows } from "../src/stream.js";
import type { ColumnRule } from "../src/types.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const arg = (n: string, d?: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const model = arg("model");
const base = arg("base", process.env.LMSTUDIO_BASE_URL ?? "http://localhost:1234/v1")!;
type Label = { sensitive?: boolean; types?: string[]; text?: boolean };
const labels = JSON.parse(fs.readFileSync(path.join(root, "eval", "columns", "labels.json"), "utf8")) as { files: Record<string, Record<string, Label>> };

interface Score {
  mode: string;
  sensitive: number;
  confident: number;
  scanned: number;
  exposed: number;
  leaks: number;
  nonSensitive: number;
  readable: number;
  typed: number;
  sentToModel: number;
  modelMs: number;
  errors: string[];
}

async function run(mode: string, classifier?: ColumnClassifier, samples = false): Promise<Score> {
  const sc: Score = { mode, sensitive: 0, confident: 0, scanned: 0, exposed: 0, leaks: 0, nonSensitive: 0, readable: 0, typed: 0, sentToModel: 0, modelMs: 0, errors: [] };
  for (const [file, cols] of Object.entries(labels.files)) {
    const [table] = await ingestAnyInput(fs.readFileSync(path.join(root, "eval", file), "utf8"), path.basename(file));
    const sample = sampleRows(table.rows, 60);
    const profiles = classifyColumns(table.headers, sample);
    let rules: Record<string, ColumnRule> = {};
    if (classifier) {
      const ev = uncertainEvidence(table.headers, sample, profiles, samples);
      sc.sentToModel += ev.length;
      if (ev.length) {
        const t0 = performance.now();
        try {
          rules = verdictsToRules(await classifier(ev), profiles, 0.6, ev);
        } catch (err) {
          sc.errors.push(`${file}: ${(err as Error).message}`);
        }
        sc.modelMs += performance.now() - t0;
      }
    }
    for (const p of profiles) if (rules[p.name]) applyRuleToProfile(p, rules[p.name]);
    const out = await new SwaparangEngine(new SwaparangState({ salt: `cols-${mode}` })).cloakTable(table, { columnRules: rules });
    for (const p of profiles) {
      const label = cols[p.name];
      if (!label || label.text) continue;
      const cloaked = out.cloakedRows.map((r) => String(r[p.name] ?? ""));
      if (label.sensitive) {
        sc.sensitive++;
        if (p.handling === "passthrough") sc.exposed++;
        else if (p.action === "ignore") sc.scanned++;
        else sc.confident++;
        if (label.types?.includes(p.concept)) sc.typed++;
        else if (process.env.COL_DEBUG) console.error("TYPE", mode, file, p.name, p.concept);
        // per row: the real value must not survive in its own cell (fake cities may equal another row's real city)
        const leaked = table.rows.filter((r, i) => {
          const v = String(r[p.name] ?? "").trim();
          return v.length >= 3 && cloaked[i].includes(v);
        }).length;
        sc.leaks += leaked;
        if (leaked && process.env.COL_DEBUG) console.error("LEAK", mode, file, p.name, p.concept, p.handling, p.action, leaked);
      } else {
        sc.nonSensitive++;
        const same = table.rows.filter((r, i) => String(r[p.name] ?? "") === cloaked[i]).length;
        if (same / Math.max(1, table.rows.length) >= 0.9) sc.readable++;
        else if (process.env.COL_DEBUG) console.error("MASKED", mode, file, p.name, p.concept);
      }
    }
  }
  return sc;
}

const results: Score[] = [await run("rules")];
if (model) {
  const classifier = openAiColumnClassifier({ baseUrl: base, model });
  results.push(await run("rules + model (shapes)", classifier, false));
  results.push(await run("rules + model (samples)", openAiColumnClassifier({ baseUrl: base, model }), true));
}

const pct = (a: number, b: number) => `${b ? Math.round((100 * a) / b) : 0}%`;
const lines = [
  `# Column classifier eval${model ? ` · ${model}` : ""}`,
  "",
  `Run ${new Date().toISOString()} · ${results[0].sensitive} sensitive and ${results[0].nonSensitive} non-sensitive labelled columns in 6 synthetic files`,
  "",
  `| Metric | ${results.map((r) => r.mode).join(" | ")} |`,
  `|---|${results.map(() => "---").join("|")}|`,
  `| Sensitive columns confidently protected | ${results.map((r) => pct(r.confident, r.sensitive)).join(" | ")} |`,
  `| Sensitive columns only scanned cell by cell | ${results.map((r) => pct(r.scanned, r.sensitive)).join(" | ")} |`,
  `| Sensitive columns left readable | ${results.map((r) => r.exposed).join(" | ")} |`,
  `| Real sensitive values left after cloaking | ${results.map((r) => r.leaks).join(" | ")} |`,
  `| Sensitive columns with an acceptable type | ${results.map((r) => pct(r.typed, r.sensitive)).join(" | ")} |`,
  `| Non-sensitive columns kept readable | ${results.map((r) => pct(r.readable, r.nonSensitive)).join(" | ")} |`,
  `| Unsure columns sent to the model | ${results.map((r) => r.sentToModel).join(" | ")} |`,
  `| Model time (all files) | ${results.map((r) => `${Math.round(r.modelMs)} ms`).join(" | ")} |`,
  ...(results.some((r) => r.errors.length) ? ["", "Errors:", ...results.flatMap((r) => r.errors.map((e) => `- ${r.mode}: ${e}`))] : [])
];
fs.mkdirSync(path.join(root, "eval", "results"), { recursive: true });
fs.writeFileSync(path.join(root, "eval", "results", "latest-columns.md"), lines.join("\n") + "\n");
console.log(lines.join("\n"));
