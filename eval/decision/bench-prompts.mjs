// Tries wordings of Swaparang's yes/no question ("is this word personal?") on one model, through the same
// prompt layout and logprobs read-out as src/decision.ts, and saves P(yes) per word for each wording.
// Inside the cloak container:
//   SWAPARANG_DECISION_MODEL=gemma4:e2b node bench-prompts.mjs dev.json [variant ...] > out.json
import fs from "node:fs";

const URL_ = (process.env.SWAPARANG_DECISION_URL || "http://ollama:11434/v1").replace(/\/+$/, "");
const MODEL = process.env.SWAPARANG_DECISION_MODEL;
const LETTERS = "ABCDEFGHIJ";
const LETTER_RULE = "Reply with the letter of exactly one option and nothing else.";

const NO = "no: it is not about a specific private individual (an ordinary word or verb, a month, a language, a product, app or software, a brand or company mentioned in general, a public place or city mentioned as a place, a famous or public figure, or a job title)";
const YES = "yes: it points to a specific private individual (their name, nickname, private address or home area, ID or account number, contact detail or handle, or the employer, bank, school or clinic they personally use)";
const HIDE_NO = "no, safe to send: an ordinary word or verb, a month, a language, a product, app or software, a brand or company mentioned in general, a public city or place mentioned as a place, a famous or public figure, or a job title";
const HIDE_YES = "yes, hide it: a person's name (even a lone first name, surname or nickname, in any case), a home address or home area, an ID, account or reference number, a phone, email or handle, or the employer, bank, school or clinic of a particular person";
const ROLE = "You are the privacy filter of a company. Before a message leaves the company for an outside AI service, you decide which words must be hidden. People's names, even a single lowercase first name, always count as private. Public things (cities as places, brands in general, famous people, ordinary words) do not.";
const EXAMPLES = [
  'Examples:',
  '"Tell tanvir the invoice is ready." word "tanvir" -> hide (a person\'s first name)',
  '"Ravindran signed the lease yesterday." word "Ravindran" -> hide (a surname)',
  '"She moved to Indiranagar last spring." word "Indiranagar" -> hide (where someone lives)',
  '"Is Lisbon nice in May?" word "Lisbon" -> safe (a city as a place)',
  '"Our team uses Trello for tasks." word "Trello" -> safe (an app)',
  '"Roger Federer retired in 2022." word "Federer" -> safe (a famous person)',
  '"Ask the accountant about it." word "accountant" -> safe (a job title)',
  '"Her account number is 55102233." word "55102233" -> hide (an account number)'
].join("\n");

const VARIANTS = {
  current: { system: "You make one decision. " + LETTER_RULE, q: (s) => `In this message, does "${s}" refer to a specific private individual, or to something that is theirs?`, options: [NO, YES], yes: 1 },
  swapped: { system: "You make one decision. " + LETTER_RULE, q: (s) => `In this message, does "${s}" refer to a specific private individual, or to something that is theirs?`, options: [YES, NO], yes: 0 },
  hide: { system: "You make one decision. " + LETTER_RULE, q: (s) => `Before this message is sent to an outside AI service, should "${s}" be replaced with a stand-in to protect someone's privacy?`, options: [HIDE_NO, HIDE_YES], yes: 1 },
  role: { system: ROLE + " " + LETTER_RULE, q: (s) => `Before this message is sent to an outside AI service, should "${s}" be replaced with a stand-in to protect someone's privacy?`, options: [HIDE_NO, HIDE_YES], yes: 1 },
  examples: { system: ROLE + "\n\n" + EXAMPLES + "\n\n" + LETTER_RULE, q: (s) => `Before this message is sent to an outside AI service, should "${s}" be replaced with a stand-in to protect someone's privacy?`, options: [HIDE_NO, HIDE_YES], yes: 1 },
  name: { system: "You make one decision. " + LETTER_RULE, q: (s) => `In this message, is "${s}" a person's name or nickname, or a personal detail about someone (their home address or area, an ID or account number, a phone, email or handle, or the employer, bank, school or clinic they use)?`, options: [HIDE_NO.replace("no, safe to send", "no"), HIDE_YES.replace("yes, hide it", "yes")], yes: 1 }
};

const prompt = (state, question, options) =>
  `Options:\n${options.map((o, i) => `${LETTERS[i]}) ${o}`).join("\n")}\n\nState:\n<<<\n${state}\n>>>\n\nQuestion: ${question}\nAnswer with one option letter:`;

async function ask(v, text, span) {
  const t0 = Date.now();
  const res = await fetch(`${URL_}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, temperature: 0, reasoning_effort: "none", max_tokens: 1, logprobs: true, top_logprobs: 20,
      messages: [{ role: "system", content: v.system }, { role: "user", content: prompt(text, v.q(span), v.options) }] }),
    signal: AbortSignal.timeout(600000)
  });
  const j = await res.json();
  const raw = v.options.map(() => 0);
  for (const c of j.choices?.[0]?.logprobs?.content?.[0]?.top_logprobs ?? []) {
    const i = LETTERS.indexOf(String(c.token).trim().toUpperCase());
    if (i >= 0 && i < raw.length) raw[i] += Math.exp(c.logprob);
  }
  const sum = raw.reduce((a, b) => a + b, 0);
  return { p: sum ? raw[v.yes] / sum : 0, ms: Date.now() - t0 };
}

const [file, ...names] = process.argv.slice(2);
const { cases } = JSON.parse(fs.readFileSync(file, "utf8"));
const out = { model: MODEL, variants: {} };
await ask(VARIANTS.current, "Hello there.", "Hello"); // load the model
for (const name of names.length ? names : Object.keys(VARIANTS)) {
  const rows = [];
  for (const c of cases) rows.push(await ask(VARIANTS[name], c.text, c.span));
  out.variants[name] = rows.map((r) => ({ p: Number(r.p.toFixed(3)), ms: r.ms }));
  console.error(`${new Date().toTimeString().slice(0, 8)} ${name} done`);
}
console.log(JSON.stringify(out));
