// Asks the decision model Swaparang's two questions (yes/no, then the kind) about each word in a cases
// file, through Swaparang's own makeDecider. Inside the cloak container:
//   node bench-qwen.mjs cases.json > qwen.json     (DECISION_MODULE=path/to/decision.js to try a build)
import fs from "node:fs";

const mod = await import(process.env.DECISION_MODULE || "/app/dist/decision.js");
const { makeDecider, PERSONAL_QUESTION, PERSONAL_OPTIONS, KIND_QUESTION, KIND_OPTIONS } = mod;
const KIND_LABELS = ["ADDRESS", "PERSON", "ORG", "ID", "CONTACT"];
const threshold = Number(process.env.SWAPARANG_DECISION_THRESHOLD || 0.5);

const { cases } = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const decide = makeDecider({
  baseUrl: process.env.SWAPARANG_DECISION_URL,
  model: process.env.SWAPARANG_DECISION_MODEL,
  method: process.env.SWAPARANG_DECISION_METHOD || "auto",
  timeoutMs: 60000
});
await decide("Hello there.", PERSONAL_QUESTION("Hello"), PERSONAL_OPTIONS); // warm up
const out = [];
for (const c of cases) {
  const yes = await decide(c.text, PERSONAL_QUESTION(c.span), PERSONAL_OPTIONS);
  const p = yes.probs[1];
  let label = "";
  let ms = yes.ms;
  if (p >= threshold) {
    const kind = await decide(c.text, KIND_QUESTION(c.span), KIND_OPTIONS);
    ms += kind.ms;
    label = KIND_LABELS[kind.choice];
    if ((label === "CONTACT" || label === "ID") && !/[\d@]/.test(c.span)) label = "PERSON";
  }
  out.push({ span: c.span, personal: p >= threshold, label, p: Number(p.toFixed(3)), ms: Math.round(ms), method: yes.method });
}
console.log(JSON.stringify({ model: process.env.SWAPARANG_DECISION_MODEL, results: out }));
