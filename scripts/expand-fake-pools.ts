// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Grow the fake-value pools with a local model (LM Studio or any OpenAI-compatible endpoint).
 *
 * The model is only asked for invented names, streets, cities and company names per locale. No real
 * value, file or vault entry is ever sent. Output is cleaned (letters only, deduplicated) and merged
 * into a pool file that Swaparang reads with SWAPARANG_FAKE_POOLS; fakes are then still picked
 * deterministically, so the same person keeps the same fake.
 *
 *   npx tsx scripts/expand-fake-pools.ts --locales us,gb,de,fr --per 60 --out data/fake-pools.json
 *   SWAPARANG_FAKE_POOLS=data/fake-pools.json SWAPARANG_FAKE_LOCALES=in,us,gb,de,fr npm start
 *
 * Options: --base <url> (default LMSTUDIO_BASE_URL or http://localhost:1234/v1), --model <id>, --key <api key>
 * (or LLM_API_KEY). Use a local endpoint: these prompts carry no personal data, but there is no reason
 * to send them out either.
 */
import fs from "node:fs";
import path from "node:path";
import { BUILTIN_POOLS, cleanPool, type FakePools } from "../src/pools.js";

const LOCALE_NAMES: Record<string, string> = {
  in: "India", us: "United States", gb: "United Kingdom", de: "Germany", fr: "France", es: "Spain", it: "Italy", nl: "Netherlands",
  br: "Brazil", mx: "Mexico", jp: "Japan (romanised)", cn: "China (pinyin)", kr: "South Korea (romanised)", ar: "Gulf Arab countries (romanised)",
  za: "South Africa", au: "Australia", ca: "Canada", sg: "Singapore", pl: "Poland", se: "Sweden"
};
const FIELDS = ["first", "last", "streets", "cities", "companies"] as const;

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
}

async function ask(base: string, model: string, key: string | undefined, prompt: string): Promise<unknown> {
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({
      model,
      temperature: 0.9,
      messages: [
        { role: "system", content: "You generate fictional sample data for software testing. Reply with JSON only, no prose." },
        { role: "user", content: prompt }
      ]
    }),
    signal: AbortSignal.timeout(180_000)
  });
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  const body = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const content = body.choices?.[0]?.message?.content ?? "";
  const json = content.slice(content.indexOf("{"), content.lastIndexOf("}") + 1);
  return JSON.parse(json);
}

async function main() {
  const base = (arg("base", process.env.LMSTUDIO_BASE_URL ?? "http://localhost:1234/v1") as string).replace(/\/+$/, "");
  const model = arg("model", "local-model") as string;
  const key = arg("key", process.env.LLM_API_KEY);
  const per = Math.min(200, Math.max(10, Number(arg("per", "50"))));
  const out = path.resolve(arg("out", "data/fake-pools.json") as string);
  const locales = (arg("locales", "us,gb,de,fr") as string).split(",").map((l) => l.trim().toLowerCase()).filter(Boolean);

  const existing: Record<string, Partial<FakePools>> = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : {};
  for (const locale of locales) {
    const country = LOCALE_NAMES[locale] ?? locale;
    const prompt =
      `Invent typical but fictional values for ${country}. Return JSON with keys ` +
      `"first" (${per} common given names), "last" (${per} common family names), "streets" (${Math.ceil(per / 3)} street names without numbers), ` +
      `"cities" (${Math.ceil(per / 3)} small town names), "companies" (${Math.ceil(per / 3)} fictional company names). ` +
      `Strings only. No real public figures, no celebrities, no famous companies.`;
    try {
      const got = (await ask(base, model, key, prompt)) as Record<string, unknown>;
      const merged: Partial<FakePools> = { ...existing[locale] };
      const counts: string[] = [];
      for (const f of FIELDS) {
        const before = new Set([...(merged[f] ?? []), ...(BUILTIN_POOLS[locale]?.[f] ?? [])]);
        const fresh = cleanPool(got[f]).filter((v) => !before.has(v));
        merged[f] = [...(merged[f] ?? []), ...fresh];
        counts.push(`${f} +${fresh.length}`);
      }
      existing[locale] = merged;
      console.log(`${locale}: ${counts.join(", ")}`);
    } catch (err) {
      console.error(`${locale}: skipped (${(err as Error).message.slice(0, 200)})`);
    }
  }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(existing, null, 2));
  console.log(`Wrote ${out}. Use it with SWAPARANG_FAKE_POOLS=${out} SWAPARANG_FAKE_LOCALES=${["in", ...locales].join(",")}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
