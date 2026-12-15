// Scores the model benchmark: misses, false flags and kind accuracy, with and without Swaparang's hints.
// npx tsx eval/decision/model-bench/score-models.mts eval/decision/model-bench eval/decision
import fs from "node:fs";
import path from "node:path";
const { contextHint } = await import(new URL("../../../src/decision.ts", import.meta.url).href);

const [outDir, casesDir] = process.argv.slice(2);
const sets = ["dev", "heldout", "cases", "holdout"];
const models = [...new Set(fs.readdirSync(outDir).filter((f) => f.endsWith(".json")).map((f) => f.replace(/-(dev|heldout|cases|holdout)\.json$/, "")))];
const show = !!process.env.SHOW;

// Per-model cut-off, chosen on dev only (with hints): a miss costs 3 false flags. Then scored on all sets.
{
  const load = (m: string, s: string) => {
    const f = path.join(outDir, `${m}-${s}.json`);
    const raw = fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim() : "";
    return raw ? JSON.parse(raw).results : null;
  };
  const casesOf = (s: string) => JSON.parse(fs.readFileSync(path.join(casesDir, `${s}.json`), "utf8")).cases;
  const count = (results: any[], cases: any[], t: number) => {
    let miss = 0, over = 0;
    cases.forEach((c: any, i: number) => {
      const said = contextHint(c.text, c.span) !== "" || results[i].p >= t;
      if (said && !c.personal) over++;
      if (!said && c.personal) miss++;
    });
    return { miss, over, nP: cases.filter((c: any) => c.personal).length, n: cases.length };
  };
  console.log("\n=== with hints, cut-off tuned on dev ===");
  for (const m of models) {
    const dev = load(m, "dev");
    if (!dev) continue;
    let best = 0.3, bestCost = Infinity;
    for (let t = 0.005; t < 0.95; t += 0.005) {
      const { miss, over } = count(dev, casesOf("dev"), t);
      const cost = 3 * miss + over;
      if (cost < bestCost) { bestCost = cost; best = t; }
    }
    let line = `${m} @${best.toFixed(3)}`.padEnd(26);
    for (const s of sets) {
      const r = load(m, s);
      if (!r) { line += "—".padEnd(22); continue; }
      const { miss, over, nP, n } = count(r, casesOf(s), best);
      line += `${miss}/${nP} miss ${over}/${n - nP} flag`.padEnd(22);
    }
    console.log(line);
  }
}

for (const hints of [false, true]) {
  console.log(`\n=== ${hints ? "with hints" : "model only"} ===`);
  console.log("model".padEnd(26) + sets.map((s) => s.padEnd(22)).join("") + "kind ok   median  p90 ms/question-pair");
  for (const m of models) {
    let line = m.padEnd(26);
    let kindOk = 0, kindN = 0;
    const times: number[] = [];
    const notes: string[] = [];
    for (const s of sets) {
      const f = path.join(outDir, `${m}-${s}.json`);
      const raw = fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim() : "";
      if (!raw) { line += "—".padEnd(22); continue; }
      const { results } = JSON.parse(raw);
      const { cases } = JSON.parse(fs.readFileSync(path.join(casesDir, `${s}.json`), "utf8"));
      let miss = 0, over = 0;
      const nP = cases.filter((c: any) => c.personal).length;
      cases.forEach((c: any, i: number) => {
        const r = results[i];
        const h = hints ? contextHint(c.text, c.span) : "";
        const said = h !== "" || r.personal;
        const label = h || r.label;
        if (!h) times.push(r.ms);
        if (said && !c.personal) { over++; if (show) notes.push(`flag ${s}:${c.span}=${r.p}`); }
        if (!said && c.personal) { miss++; if (show) notes.push(`miss ${s}:${c.span}=${r.p}`); }
        if (said && c.personal) { kindN++; if (label === c.label) kindOk++; else if (show) notes.push(`kind ${s}:${c.span} ${label}≠${c.label}`); }
      });
      if (results.some((r: any) => r.method !== "logprobs")) line += "(json!) ";
      line += `${miss}/${nP} miss ${over}/${cases.length - nP} flag`.padEnd(22);
    }
    times.sort((a, b) => a - b);
    const q = (x: number) => times[Math.min(times.length - 1, Math.floor(times.length * x))] ?? 0;
    line += `${kindN ? Math.round((100 * kindOk) / kindN) : 0}%`.padEnd(10) + `${q(0.5)}`.padEnd(8) + `${q(0.9)}`;
    console.log(line);
    if (show && notes.length) console.log("   " + notes.join(" | "));
  }
}
