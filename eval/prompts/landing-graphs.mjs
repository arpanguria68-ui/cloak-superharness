// The two graphs on the front page, from saved measurements.
//   node eval/prompts/landing-graphs.mjs cases <folder>   writes len2/len4/len8.json: 2, 4 or 8 held-back
//                                                         messages joined into one, for check-prompts.mjs
//   node eval/prompts/landing-graphs.mjs                  redraws the graphs in public/landing.html from
//                                                         latency.json and ../decision/model-bench
import fs from "node:fs";
const at = (p) => new URL(p, import.meta.url);
const read = (p) => JSON.parse(fs.readFileSync(at(p), "utf8"));
const cases = read("../decision/heldout.json").cases;

const joined = (k) => {
  const out = [];
  for (let i = 0; i + k <= cases.length && out.length < 20; i += k)
    out.push({ id: `L${k}-${out.length + 1}`, group: `${k} messages`, text: cases.slice(i, i + k).map((c) => c.text).join(" "), hide: [], keep: [], pairs: [] });
  return out;
};
if (process.argv[2] === "cases") {
  for (const k of [2, 4, 8]) fs.writeFileSync(`${process.argv[3]}/len${k}.json`, JSON.stringify({ cases: joined(k) }));
  process.exit(0);
}

// ---------- latency: one dot for each message, from the first run of each length ----------
const MAX = 9000;
const pc = (v, max) => `${+((100 * v) / max).toFixed(2)}%`;
const sec = (ms) => (ms / 1000).toFixed(1);
const words = (texts) => Math.round(texts.reduce((a, t) => a + t.split(/\s+/).length, 0) / texts.length);
const rows = Object.entries(read("latency.json").runs).map(([k, runs]) => {
  const ms = [...runs[0]].sort((a, b) => a - b);
  const n = ms.length;
  const median = (ms[(n - 1) >> 1] + ms[n >> 1]) / 2;
  const p90 = ms[Math.ceil(0.9 * n) - 1];
  const w = words(k === "1" ? cases.map((c) => c.text) : joined(+k).map((c) => c.text));
  const dots = ms.map((v, i) => `<circle cx="${pc(v, MAX)}" cy="${8 + ((i * 3) % 5) * 8}" r="4"/>`).join("");
  console.log(`${w} words, ${n} messages: median ${median} ms, nine in ten within ${p90} ms, slowest ${ms[n - 1]} ms`);
  return `            <tr><th scope="row">${w} words</th><td class="dots"><svg aria-hidden="true">${dots}<line x1="${pc(median, MAX)}" x2="${pc(median, MAX)}" y1="0" y2="48"/></svg></td><td>${sec(median)} s</td><td>${sec(Math.ceil(p90 / 100) * 100)} s</td></tr>`;
});

// ---------- accuracy: the most private words caught while hiding at most x ordinary ones ----------
const P = cases.filter((c) => c.personal).length;
const N = cases.length - P;
const curve = (model) => {
  const { results } = read(`../decision/model-bench/${model}-heldout.json`);
  const best = Array(N + 1).fill(0);
  for (const t of [...results.map((r) => r.p), 2]) {
    const hit = (personal) => results.filter((r, i) => cases[i].personal === personal && r.p >= t).length;
    const x = hit(false);
    best[x] = Math.max(best[x], hit(true));
  }
  for (let x = 1; x <= N; x++) best[x] = Math.max(best[x], best[x - 1]);
  return best;
};
const START = 8;
const lines = [
  ["l-ours", "Swaparang's model", "cloak-ft-q40"],
  ["l-google", "Gemma 4 E2B, Google's 4-bit version", "gemma4_e2b-it-qat"],
  ["l-qwen", "Qwen 2.5 3B", "qwen2.5_3b"]
].map(([cls, name, model]) => ({ cls, name, best: curve(model) }));
for (const l of lines) console.log(l.name, l.best.join(" "));
const path = (b) => `M0 ${P - b[0]}` + b.slice(1).map((y, i) => `H${i + 1}V${P - y}`).join("");
const trade = [
  `          <ul class="key">`,
  ...lines.map((l) => `            <li class="${l.cls}" data-best="${l.best.join(" ")}"><i></i>${l.name} <b>${l.best[START]} of ${P}</b></li>`),
  `          </ul>`,
  `          <div class="plot">`,
  `            <svg viewBox="0 0 ${N} ${P}" preserveAspectRatio="none" aria-hidden="true">${[...lines].reverse().map((l) => `<path class="${l.cls}" d="${path(l.best)}"/>`).join("")}</svg>`,
  `            <span class="at" style="left:${pc(START, N)}"></span>`,
  ...[P, 40, 20, 0].map((y) => `            <span class="y" style="bottom:${pc(y, P)}">${y}</span>`),
  `          </div>`
];

const page = at("../../public/landing.html");
let html = fs.readFileSync(page, "utf8");
const put = (name, body) => {
  const re = new RegExp(`(<!-- ${name} -->\\r?\\n)[\\s\\S]*?([ \\t]*<!-- /${name} -->)`);
  if (!re.test(html)) throw new Error(`no ${name} marker in landing.html`);
  html = html.replace(re, (_, a, b) => a + body.join("\n") + "\n" + b);
};
put("latency", rows);
put("tradeoff", trade);
fs.writeFileSync(page, html);
