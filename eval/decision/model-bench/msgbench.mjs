// Whole messages through Swaparang's own detector (several words asked at once), timed per message.
// Inside the cloak container: URL=http://llamacpp:8080/v1 CONC=1 SWAPARANG_DECISION_MODEL=<name> node msgbench.mjs (reads /tmp/bench/dev.json)
import fs from "node:fs";
const { makeDecider, decisionTextDetector } = await import("/app/dist/decision.js");
const { cases } = JSON.parse(fs.readFileSync("/tmp/bench/dev.json", "utf8"));
const texts = [...new Set(cases.map((c) => c.text))];
const msgs = [];
for (let i = 0; i + 3 <= texts.length && msgs.length < 20; i += 3) msgs.push(texts.slice(i, i + 3).join(" "));
const decide = makeDecider({ baseUrl: process.env.URL, model: process.env.SWAPARANG_DECISION_MODEL, method: "logprobs", timeoutMs: 120000 });
let n = 0;
const detect = decisionTextDetector(decide, {
  threshold: 0.855,
  concurrency: Number(process.env.CONC || 4),
  budgetMs: 120000,
  cacheSize: 0,
  onTrace: (t) => (n += t.filter((x) => x.method !== "hint").length)
});
await detect("Hello there, Asha.");
n = 0;
const ms = [];
for (const m of msgs) {
  const t = Date.now();
  await detect(m);
  ms.push(Date.now() - t);
}
ms.sort((a, b) => a - b);
const total = ms.reduce((a, b) => a + b, 0);
console.log(`${process.env.URL} conc=${process.env.CONC || 4}: ${msgs.length} messages, ${n} model words, median ${ms[ms.length >> 1]} ms, p90 ${ms[Math.floor(ms.length * 0.9)]} ms, total ${total} ms`);
