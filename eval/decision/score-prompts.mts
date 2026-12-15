// Scores bench-prompts.mjs output: misses and false flags per wording, with Swaparang's hints, at fixed
// cut-offs and at the cut-off that suits that wording best on this set (a miss costs 3 false flags).
//   npx tsx eval/decision/score-prompts.mts eval/decision/dev.json out.json [cut-off for "fixed"]
import fs from "node:fs";
const { contextHint } = await import(new URL("../../src/decision.ts", import.meta.url).href);

const [casesFile, runFile, fixed] = process.argv.slice(2);
const { cases } = JSON.parse(fs.readFileSync(casesFile, "utf8"));
const run = JSON.parse(fs.readFileSync(runFile, "utf8"));
const nP = cases.filter((c: any) => c.personal).length;
const hinted = cases.map((c: any) => contextHint(c.text, c.span) !== "");

const count = (rows: any[], t: number) => {
  let miss = 0, over = 0;
  const missed: string[] = [], flagged: string[] = [];
  cases.forEach((c: any, i: number) => {
    const said = hinted[i] || rows[i].p >= t;
    if (said && !c.personal) { over++; flagged.push(`${c.span}=${rows[i].p}`); }
    if (!said && c.personal) { miss++; missed.push(`${c.span}=${rows[i].p}`); }
  });
  return { miss, over, missed, flagged };
};

console.log(`${run.model} on ${casesFile}: ${nP} personal, ${cases.length - nP} not (with hints)`);
for (const [name, rows] of Object.entries<any[]>(run.variants)) {
  let best = 0.5, bestCost = Infinity;
  for (let t = 0.005; t < 0.995; t += 0.005) {
    const { miss, over } = count(rows, t);
    if (3 * miss + over < bestCost) { bestCost = 3 * miss + over; best = t; }
  }
  const at = (t: number) => { const r = count(rows, t); return `${r.miss} miss ${r.over} flag`.padEnd(16); };
  const ms = rows.map((r) => r.ms).sort((a, b) => a - b)[rows.length >> 1];
  const t = fixed ? Number(fixed) : best;
  console.log(`${name.padEnd(10)} @0.3 ${at(0.3)} @0.5 ${at(0.5)} @${t.toFixed(3)} ${at(t)} median ${ms} ms`);
  if (process.env.SHOW) { const r = count(rows, t); console.log(`   missed: ${r.missed.join(", ")}\n   flagged: ${r.flagged.join(", ")}`); }
}
