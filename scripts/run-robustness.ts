// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Robustness check on datasets from other domains (eval/robustness, see make-robustness-fixtures.ts).
 * For every declared sensitive column: how many real values survive cloaking (must be 0), and how the
 * column was classified. Also checks passthrough columns stay readable and that V3 joins the second
 * sheet. Exit code 1 if any sensitive value survives.
 *
 *   npx tsx scripts/run-robustness.ts
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SwaparangState } from "../src/cache.js";
import { SwaparangEngine } from "../src/engine.js";
import { ingestAnyInput } from "../src/formats.js";
import { runVariant3 } from "../src/variants/variant3.js";

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "eval", "robustness");
const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")) as {
  datasets: Array<{ files: string[]; sensitive: string[]; passthrough: string[]; join?: string }>;
};

let failures = 0;
for (const ds of manifest.datasets) {
  const tables = [];
  for (const f of ds.files) tables.push(...(await ingestAnyInput(fs.readFileSync(path.join(dir, f), "utf8"), f)));
  const state = new SwaparangState({ salt: "robustness" });
  const engine = new SwaparangEngine(state);
  const results = [];
  for (const t of tables) results.push(await engine.cloakTable(t, { enableHybridSemantic: true }));
  console.log(`\n## ${ds.files.join(" + ")}`);
  console.log("| Column | Classified as | Real values left in cloaked output |");
  console.log("|---|---|---|");
  for (const [ti, t] of tables.entries()) {
    const res = results[ti];
    const cloakedText = JSON.stringify(res.cloakedRows);
    for (const col of t.headers) {
      const sensitive = ds.sensitive.includes(col);
      const pass = ds.passthrough.includes(col);
      if (!sensitive && !pass) continue;
      const prof = res.columns.find((c) => c.name === col)!;
      const vals = [...new Set(t.rows.map((r) => String(r[col] ?? "").trim()).filter((v) => v.length >= 3))];
      const left = vals.filter((v) => new RegExp(`(?<![A-Za-z0-9])${v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9])`).test(cloakedText)).length;
      const verdict = sensitive ? (left === 0 ? "0 ✔" : `**${left} of ${vals.length} ✖**`) : left > 0 ? `readable (${left}/${vals.length}) ✔` : "**cloaked, expected readable ✖**";
      if ((sensitive && left > 0) || (pass && left === 0)) failures++;
      console.log(`| ${col}${sensitive ? "" : " (low-risk)"} | ${prof.concept}/${prof.handling} ${prof.confidence} (${prof.method}) | ${verdict} |`);
    }
  }
  if (ds.join && tables.length > 1) {
    // A V3 question about one entity of sheet 1 must also send its rows from sheet 2
    const t0 = tables[0];
    const nameCol = t0.headers[0];
    // first entity that actually has related rows in sheet 2
    const idx = t0.rows.findIndex((r) => tables[1].rows.some((v) => String(v[ds.join!]) === String(r[ds.join!])));
    const who = String(t0.rows[Math.max(0, idx)][nameCol]);
    const key = String(t0.rows[Math.max(0, idx)][ds.join]);
    const expected = tables[1].rows.map((r, i) => (String(r[ds.join!]) === key ? i + 1 : 0)).filter(Boolean);
    const trace = await runVariant3(tables, `Summarise everything about ${who}`, { provider: "mock", model: "m" }, new SwaparangState({ salt: "robustness-join" }));
    const wire = JSON.stringify(trace.outboundPayload);
    const joined = expected.filter((n) => wire.includes(`[S2!R${n}]`)).length;
    if (expected.length && joined < expected.length) failures++;
    console.log(`\nV3 join on ${ds.join}: ${joined} of ${expected.length} related rows from sheet 2 sent ${joined === expected.length ? "✔" : "✖"}`);
  }
}
console.log(`\n${failures === 0 ? "All checks passed" : `${failures} check(s) failed`}`);
process.exit(failures === 0 ? 0 : 1);
