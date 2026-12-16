// npx tsx eval/rules/score.mts [--holdout | --final] [--quiet]   (the built-in rules alone, the way a file or tool output is read)
import { SwaparangState } from "../../src/cache.ts";
import { encodeText } from "../../src/encoder.ts";
import { DEFAULT_RULES, evaluateText } from "../../src/guardrails.ts";
const { addresses, secrets } = await import(process.argv.includes("--final") ? "./final.mjs" : process.argv.includes("--holdout") ? "./holdout.mjs" : "./cases.mjs");
const quiet = process.argv.includes("--quiet");
const run = async (t: string) => (await encodeText(evaluateText(t, "data", DEFAULT_RULES).text, new SwaparangState({ salt: "rules" }))).cloaked;
for (const [name, set] of Object.entries({ addresses, secrets })) {
  let hidden = 0, removed = 0, same = 0;
  for (const [t, must] of set.hide as string[][]) {
    const out = await run(t), seen = must.split("|").filter((m) => out.includes(m));
    if (!seen.length) hidden++;
    if (!seen.length && /REDACTED|SUPPRESSED/.test(out)) removed++;
    if (seen.length && !quiet) console.log(`  missed   ${JSON.stringify(t)}\n        -> ${JSON.stringify(out)}`);
  }
  for (const t of set.keep as string[]) {
    const out = await run(t);
    if (out === t) same++;
    else if (!quiet) console.log(`  changed  ${JSON.stringify(t)}\n        -> ${JSON.stringify(out)}`);
  }
  console.log(`${name}: hidden ${hidden} of ${set.hide.length}${name === "secrets" ? ` (removed, not swapped: ${removed})` : ""}; left alone ${same} of ${set.keep.length}`);
}
