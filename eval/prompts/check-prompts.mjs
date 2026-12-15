// Runs eval/prompts/golden-prompts.json through Swaparang's typed-prompt path: the prompt seeder (rules file,
// text model, decision model, as set up in the environment), then encodeText, then decodeText.
//
// Inside the cloak container (live models):  node check-prompts.mjs golden-prompts.json
// Locally (rules only, no models):            DIST=../../src npx tsx eval/prompts/check-prompts.mjs eval/prompts/golden-prompts.json
// Also takes the decision model's case files (one labelled word per message), e.g. ../decision/heldout.json.
// VAULT=1 lists every stand-in. SHOW=1 prints what the model receives for every case. Exit code 1 when any case fails.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const dist = process.env.DIST ? path.resolve(process.env.DIST) : "/app/dist";
const ext = fs.existsSync(path.join(dist, "cache.ts")) ? ".ts" : ".js";
const load = (m) => import(pathToFileURL(path.join(dist, m + ext)).href);
const { SwaparangState } = await load("cache");
const { encodeText } = await load("encoder");
const { decodeText } = await load("decoder");
const { promptSeederFromEnv } = await load("prompt-models");

const file = process.argv[2] || new URL("./golden-prompts.json", import.meta.url).pathname;
const cases = JSON.parse(fs.readFileSync(file, "utf8")).cases.map((c, i) =>
  c.span === undefined ? c : { id: `H${i + 1}`, group: c.personal ? "personal" : "ordinary", text: c.text, hide: c.personal ? [c.span] : [], keep: c.personal ? [] : [c.span], pairs: [] }
);
const only = process.env.CASES ? new Set(process.env.CASES.split(",")) : null;
const seed = promptSeederFromEnv(process.env, { log: (l) => console.log(`# ${l}`) });
if (!seed) console.log("# no models set up: rules only");

const lower = (s) => s.toLowerCase();
const words = (s) => lower(s).split(/[\s._-]+/).map((w) => w.replace(/[^\p{L}]/gu, "")).filter(Boolean);
const hasWord = (text, w) => new RegExp(`(^|[^\\p{L}])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\p{L}]|$)`, "iu").test(text);

let failed = 0;
let falseFlags = 0;
const byGroup = new Map();
for (const c of cases) {
  if (only && !only.has(c.id)) continue;
  const state = new SwaparangState({ salt: `golden-${c.id}-${Date.now()}` });
  const problems = [];
  const notes = [];
  const t0 = Date.now();
  if (seed) await seed([{ text: c.text, typed: true }], state);
  const { cloaked } = await encodeText(c.text, state);
  const ms = Date.now() - t0;

  // 1. personal values gone: the whole value, and each word of 4+ letters of a name
  for (const h of c.hide) {
    if (lower(cloaked).includes(lower(h))) problems.push(`leaked "${h}"`);
    else if (!/[\d@]/.test(h)) for (const w of words(h).filter((x) => x.length >= 4)) if (hasWord(cloaked, w)) problems.push(`leaked part "${w}" of "${h}"`);
  }
  // 2. ordinary words kept (a miss is a false flag, not a failure)
  for (const k of c.keep) if (!cloaked.includes(k)) notes.push(`false flag: "${k}" cloaked`);
  // 3. a name and its address: the address's stand-in is made of the name's stand-in words
  for (const [name, email] of c.pairs) {
    const fn = state.vault.getByReal("PersonName", name)?.fake;
    const fe = state.vault.getByReal("Email", email)?.fake;
    if (!fn || !fe) { problems.push(`pair ${name}: ${!fn ? "name" : "address"} not cloaked`); continue; }
    const nameW = words(fn);
    const local = words(fe.split("@")[0]);
    const ok = local.length > 0 && local.every((w) => nameW.includes(w) || (w.length === 1 && nameW.some((n) => n[0] === w)));
    if (!ok) problems.push(`pair mismatch: "${fn}" vs "${fe}"`);
    // a reply written with the stand-ins comes back with the real ones
    const back = decodeText(`Dear ${fn}, I have written to ${fe} as asked.`, state).restored;
    if (!back.includes(name) || !lower(back).includes(lower(email))) problems.push(`reply not restored: ${back}`);
  }
  // 4. the prompt itself restores exactly
  const restored = decodeText(cloaked, state).restored;
  if (restored !== c.text) problems.push(`restore differs: ${restored}`);

  falseFlags += notes.length;
  const g = byGroup.get(c.group) ?? { n: 0, pass: 0 };
  g.n++;
  if (!problems.length) g.pass++;
  byGroup.set(c.group, g);
  if (problems.length) failed++;
  const mark = problems.length ? "FAIL" : notes.length ? "pass*" : "pass";
  console.log(`${mark.padEnd(5)} ${c.id.padEnd(5)} ${String(ms).padStart(5)} ms  ${[...problems, ...notes].join("; ")}`);
  if (process.env.SHOW || problems.length) console.log(`        model saw: ${cloaked}`);
  if (process.env.VAULT) for (const r of state.vault.allRecords()) console.log(`        vault: ${r.concept} "${r.real}" -> "${r.fake}"`);
}
console.log("\ngroup        passed");
for (const [g, v] of byGroup) console.log(`${g.padEnd(12)} ${v.pass}/${v.n}`);
const total = [...byGroup.values()].reduce((a, v) => a + v.n, 0);
console.log(`\n${total - failed}/${total} cases pass, ${falseFlags} false flag(s) (ordinary words cloaked)`);
process.exit(failed ? 1 : 0);
