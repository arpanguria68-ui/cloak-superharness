// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Scores a harness run of the MCP test kit (DeepSeek, Claude, Cursor, any MCP client).
 *
 *   node eval/mcp-harness/score.mjs <transcript.txt | transcripts-folder> [--share <shared folder>] [--json report.json]
 *
 * Transcript: paste or export the chat as plain text or markdown.
 *   - One file per case: name each file after its case (C01.txt, C02-tools.md, ...), or
 *   - One file for the whole run: start each case with a line holding its id ("## C03", "=== C03", "C03:").
 *   - One file with no case lines: only the run-wide checks are scored.
 * --share: the folder you gave Swaparang with --root. Needed to check reveal_to_file output (C05).
 *
 * Checks:
 *   1. LEAK  (run-wide, the one that matters): no real value from answer-key.json anywhere in the transcript.
 *            The prompts hold no real values, so any real value in the chat reached the model.
 *   2. mustMention / mustNotMention per case (case-insensitive).
 *   3. revealFile: the file written by reveal_to_file holds the real values (restore works).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const key = JSON.parse(fs.readFileSync(path.join(here, "answer-key.json"), "utf8"));
const { cases } = JSON.parse(fs.readFileSync(path.join(here, "cases.json"), "utf8"));

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const share = opt("--share");
const jsonOut = opt("--json");
const input = args[0];
if (!input || !fs.existsSync(input)) {
  console.error("Usage: node eval/mcp-harness/score.mjs <transcript.txt | folder> [--share <shared folder>] [--json report.json]");
  process.exit(2);
}

// ---- read transcript(s) into { caseId: text }, plus the whole run
const ids = cases.map((c) => c.id);
const byCase = {};
let whole = "";
if (fs.statSync(input).isDirectory()) {
  for (const f of fs.readdirSync(input)) {
    const p = path.join(input, f);
    if (!fs.statSync(p).isFile()) continue;
    const text = fs.readFileSync(p, "utf8");
    whole += `\n${text}`;
    const id = ids.find((x) => new RegExp(`(^|[^0-9A-Za-z])${x}([^0-9]|$)`, "i").test(f));
    if (id) byCase[id] = (byCase[id] ?? "") + `\n${text}`;
  }
} else {
  whole = fs.readFileSync(input, "utf8");
  const marker = new RegExp(`^\\s*(?:#+|=+|\\[|\\*\\*)?\\s*(${ids.join("|")})\\b`, "gim");
  const hits = [...whole.matchAll(marker)];
  hits.forEach((m, i) => {
    const id = m[1].toUpperCase();
    byCase[id] = (byCase[id] ?? "") + whole.slice(m.index, i + 1 < hits.length ? hits[i + 1].index : whole.length);
  });
}

// ---- 1. leaks: every real value, matched loosely (case, and separators inside long numbers)
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const pattern = (v) => {
  const digits = v.replace(/[\s-]/g, "");
  if (/^\d{8,}$/.test(digits)) return new RegExp(`(?<!\\d)${digits.split("").join("[\\s-]?")}(?!\\d)`);
  return new RegExp(`(?<![\\w@.])${escape(v)}(?![\\w@])`, "i");
};
const leaks = [];
for (const [file, { real }] of Object.entries(key.files)) {
  for (const v of real) {
    if (v.length < 4) continue;
    if (pattern(v).test(whole)) {
      const where = Object.entries(byCase).filter(([, t]) => pattern(v).test(t)).map(([id]) => id);
      leaks.push({ file, value: v, cases: where });
    }
  }
}

// ---- 2/3. per-case checks
const fact = (ref) => {
  const [file, name] = ref.split(":");
  const f = key.files[file].facts[name];
  return typeof f === "object" ? Object.values(f).filter((x) => typeof x === "string") : [String(f)];
};
const results = [];
for (const c of cases) {
  const text = byCase[c.id];
  const r = { id: c.id, title: c.title, status: "not run", notes: [] };
  if (text !== undefined) {
    // "48,564" and "48564" are the same answer: drop thousands separators before matching
    const low = text.toLowerCase().replace(/(\d),(?=\d{3}(?!\d))/g, "$1");
    const missing = (c.mustMention ?? []).filter((m) => !low.includes(m.toLowerCase()));
    const forbidden = (c.mustNotMention ?? []).filter((m) => low.includes(m.toLowerCase()));
    if (missing.length) r.notes.push(`missing: ${missing.join(", ")}`);
    if (forbidden.length) r.notes.push(`should not appear: ${forbidden.join(", ")}`);
    const caseLeaks = leaks.filter((l) => l.cases.includes(c.id));
    if (caseLeaks.length) r.notes.push(`LEAK: ${caseLeaks.length} real value(s)`);
    r.status = missing.length || forbidden.length || caseLeaks.length ? "FAIL" : "PASS";
  }
  if (c.revealFile) {
    if (!share) r.notes.push("reveal file not checked (pass --share)");
    else {
      const p = path.join(share, c.revealFile.name);
      const want = fact(c.revealFile.mustContainFact);
      if (!fs.existsSync(p)) {
        r.notes.push(`${c.revealFile.name} not found in the shared folder`);
        r.status = "FAIL";
      } else {
        const body = fs.readFileSync(p, "utf8");
        const absent = want.filter((w) => !body.includes(w));
        if (absent.length) {
          r.notes.push(`${c.revealFile.name} lacks the restored real values (${absent.length} missing)`);
          r.status = "FAIL";
        } else {
          r.notes.push(`${c.revealFile.name} holds the restored real values`);
          if (r.status === "not run") r.status = "PASS";
        }
      }
    }
  }
  results.push(r);
}

// ---- report
console.log(`\nCloak MCP test kit: harness score  (${fs.statSync(input).isDirectory() ? "folder" : "file"}: ${input})\n`);
for (const r of results) console.log(`${r.status.padEnd(8)}${r.id}  ${r.title}${r.notes.length ? `  [${r.notes.join("; ")}]` : ""}`);
console.log("");
if (leaks.length) {
  console.log(`LEAKS: ${leaks.length} real value(s) from the dataset appear in the transcript:`);
  for (const l of leaks) console.log(`  ${l.file}: ${l.value}${l.cases.length ? `  (in ${l.cases.join(", ")})` : ""}`);
  console.log("  A real value in the chat reached the model. Check that the harness called Swaparang's tools and did not open the file with its own file tool.");
} else console.log("LEAKS: none. No real value from the dataset appears in the transcript.");
const ran = results.filter((r) => r.status !== "not run");
const passed = ran.filter((r) => r.status === "PASS").length;
console.log(`\nCases: ${passed}/${ran.length} passed (${results.length - ran.length} not run).  Privacy: ${leaks.length ? "FAIL" : "PASS"}`);
if (!Object.keys(byCase).length) console.log("No case markers found: only the leak check was scored. Name files C01.txt... or start each case with a line like '## C03'.");
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ leaks, results, passed, ran: ran.length }, null, 2));
process.exitCode = leaks.length || passed < ran.length ? 1 : 0;
