// Scores saved yes/no answers (from the formats run) with and without the pattern hints.
// node eval/decision/score-variants.mjs eval/decision/dev.json eval/decision/dev-variants.json [cut-off]
import fs from "node:fs";

const [casesFile, runFile, cut = "0.3"] = process.argv.slice(2);
const { cases } = JSON.parse(fs.readFileSync(casesFile, "utf8"));
const runs = JSON.parse(fs.readFileSync(runFile, "utf8"));
const threshold = Number(cut);

// the word right after "lives in", "moved to", "flat in", "his place at" ...: where someone lives
const HOME = /\b(?:lives?|living|stays?|staying|moved|shifted|resides?|residing)\s+(?:in|at|to|near)\s+$|\b(?:flat|house|home|place|address)\s+(?:in|at|is)\s+$/i;
// capital letters then four or more digits: a reference number ("CLM-778213", "PX88213")
const CODE = /^(?=(?:\D*\d){4})[A-Z]{1,5}-?\d[\dA-Z-]*$/;
export function hint(text, span) {
  const at = text.indexOf(span);
  if (at >= 0 && HOME.test(text.slice(Math.max(0, at - 40), at))) return "ADDRESS";
  if (CODE.test(span)) return "ID";
  return "";
}

const nP = cases.filter((c) => c.personal).length;
for (const [name, run] of Object.entries(runs)) {
  // a run saved as an array follows the cases file; one keyed by "text\0span" works with any order
  const results = Array.isArray(run) ? run : cases.map((c) => run[c.text + "\u0000" + c.span]);
  if (results.some((r) => !r)) { console.log(`${name}: some words have no saved answer`); continue; }
  for (const withHints of [false, true]) {
    let miss = 0, over = 0;
    const missed = [], flagged = [];
    results.forEach((r, i) => {
      const c = cases[i];
      const said = (withHints && hint(c.text, c.span) !== "") || r.p >= threshold;
      if (said === c.personal) return;
      if (c.personal) { miss++; missed.push(`${c.span}=${r.p}`); } else { over++; flagged.push(`${c.span}=${r.p}`); }
    });
    const ms = results.map((r) => r.ms).sort((a, b) => a - b)[results.length >> 1];
    console.log(`${(name + (withHints ? "+hints" : "")).padEnd(14)} missed ${String(miss).padStart(2)}/${nP}  flagged ${String(over).padStart(2)}/${cases.length - nP}  median ${ms} ms`);
    if (process.env.SHOW) console.log(`   missed: ${missed.join(", ")}\n   flagged: ${flagged.join(", ")}`);
  }
}
