// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Value-free column audit for your own data: prints, per column, only its header, how it was
 * classified, the SHAPE of its values (letters -> A/a, digits -> 9, e.g. "9999999999"), counts, and
 * how often a real value from that column reaches the model unchanged. Never prints a value.
 *
 *   npx tsx scripts/audit-columns.ts --data "C:\path\bank.xlsx" [--questions 10]
 */
import fs from "node:fs";
import path from "node:path";
import { ingestAnyInput } from "../src/formats.js";
import { createApp } from "../src/server.js";

const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const file = arg("data");
if (!file) throw new Error('Usage: npx tsx scripts/audit-columns.ts --data "<file>"');
const nQ = Number(arg("questions", "10"));
const tables = await ingestAnyInput(/\.(xlsx|xlsm)$/i.test(file) ? fs.readFileSync(file) : fs.readFileSync(file, "utf8"), path.basename(file));
const t = tables[0];
const str = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim());
const shape = (v: string) => v.replace(/[A-Z]/g, "A").replace(/[a-z]+/g, "a").replace(/\d/g, "9").replace(/\s+/g, " ").slice(0, 16);

// Ask V1 and V3 about random rows (by row number only, so the question itself carries no value)
const { app } = createApp({ auth: "off", salt: `audit-${Date.now()}`, guardrailsPath: null, usersPath: null });
const server = app.listen(0);
const port = (server.address() as { port: number }).port;
const exposed = new Map<string, { seen: number; raw: number }>();
const columnsByVariant: Record<string, Array<{ name: string; concept: string; handling: string; confidence: number }>> = {};
try {
  for (const variant of ["v1", "v3"]) {
    for (let q = 0; q < nQ; q++) {
      const rowNo = 1 + Math.floor(((q * 7919) % t.rows.length));
      const res = await fetch(`http://127.0.0.1:${port}/api/${variant}/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: `Show every field of record R${rowNo} and S1!R${rowNo}`, tables, provider: { provider: "mock", model: "m" } })
      });
      const j = (await res.json()) as any;
      if (!res.ok) continue;
      columnsByVariant[variant] ??= j.trace.columns;
      const wire = JSON.stringify(j.trace.outboundPayload?.body ?? "");
      // Which real rows were sent? Their tags tell us; compare each sent row's real cells to the wire
      const sent = [...wire.matchAll(/\[(?:S1!)?R(\d+)\]/g)].map((m) => Number(m[1]) - 1);
      for (const idx of new Set(sent)) {
        const row = t.rows[idx];
        if (!row) continue;
        for (const h of t.headers) {
          const v = str(row[h]);
          if (v.length < 3) continue;
          const e = exposed.get(h) ?? { seen: 0, raw: 0 };
          e.seen++;
          const esc = JSON.stringify(v).slice(1, -1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          if (new RegExp(`(?<![A-Za-z0-9])${esc}(?![A-Za-z0-9])`).test(wire)) e.raw++;
          exposed.set(h, e);
        }
      }
    }
  }
} finally {
  server.close();
}

console.log(`Rows: ${t.rows.length} · columns: ${t.headers.length}\n`);
console.log("| Column | V1 class | V3 class | Filled | Distinct | Top shapes | Real value sent unchanged |");
console.log("|---|---|---|---|---|---|---|");
for (const h of t.headers) {
  const vals = t.rows.map((r) => str(r[h])).filter(Boolean);
  const shapes = new Map<string, number>();
  for (const v of vals) shapes.set(shape(v), (shapes.get(shape(v)) ?? 0) + 1);
  const top = [...shapes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([s, n]) => `\`${s}\` ${Math.round((n / vals.length) * 100)}%`).join(", ");
  const c1 = columnsByVariant.v1?.find((c) => c.name === h);
  const c3 = columnsByVariant.v3?.find((c) => c.name === h);
  const fmt = (c?: { concept: string; handling: string; confidence: number }) => (c ? `${c.concept}/${c.handling} ${c.confidence}` : "–");
  const e = exposed.get(h);
  console.log(`| ${h} | ${fmt(c1)} | ${fmt(c3)} | ${vals.length} | ${new Set(vals.map((v) => v.toLowerCase())).size} | ${top} | ${e ? `${e.raw}/${e.seen}` : "not sent"} |`);
}
