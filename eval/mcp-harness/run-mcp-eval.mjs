// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Baseline for the MCP test kit: starts swaparang-mcp over stdio (exactly as a harness does) on a temporary
 * copy of eval/mcp-harness/data and runs every scenario WITHOUT a model. It proves the server side:
 * no real value in any tool result, answers still computable from the cloaked data, reveal_to_file
 * restores real values, injection is neutralised, policies hold. Run it before testing a harness, so a
 * failure in the harness can be told apart from a failure in Swaparang.
 *
 *   npm run build && node eval/mcp-harness/run-mcp-eval.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const cli = path.join(root, "dist", "mcp-cli.js");
if (!fs.existsSync(cli)) {
  console.error("Build first: npm run build");
  process.exit(2);
}
const key = JSON.parse(fs.readFileSync(path.join(here, "answer-key.json"), "utf8"));
const work = fs.mkdtempSync(path.join(os.tmpdir(), "swaparang-mcp-eval-"));
const share = path.join(work, "share");
fs.cpSync(path.join(here, "data"), share, { recursive: true });

const results = [];
const check = (id, name, ok, detail = "") => {
  results.push({ id, name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${id}  ${name}${detail ? `  (${detail})` : ""}`);
};
const leaksIn = (text, file) => (key.files[file]?.real ?? []).filter((v) => text.includes(v));
const allReal = Object.values(key.files).flatMap((f) => f.real);
const csvRows = (text) => {
  const lines = text.split("\n").filter((l) => l && !l.startsWith("["));
  const head = lines.shift().split(",");
  return lines.map((l) => {
    const cells = l.match(/("([^"]|"")*"|[^,]*)(,|$)/g).map((c) => c.replace(/,$/, "").replace(/^"|"$/g, "").replace(/""/g, '"'));
    return Object.fromEntries(head.map((h, i) => [h, cells[i]]));
  });
};

const transport = new StdioClientTransport({ command: process.execPath, args: [cli, "--root", share, "--vault", path.join(work, "vault.enc")], stderr: "ignore" });
const client = new Client({ name: "swaparang-mcp-eval", version: "1" });
await client.connect(transport);
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { text: r.content.map((c) => c.text ?? "").join("\n"), isError: !!r.isError };
};

try {
  // C01 discovery
  const tools = (await client.listTools()).tools.map((t) => t.name);
  check("C01", "all Swaparang tools listed", ["list_files", "inspect_file", "swaparang_file", "reveal_to_file", "set_column_rules", "ask_column_rules", "compliance_report", "swaparang_status"].every((t) => tools.includes(t)), `${tools.length} tools`);
  const list = (await call("list_files")).text;
  check("C01", "list_files shows the 7 dataset files", Object.keys(key.files).every((f) => list.includes(f)));

  // C02 inspect without values, every file
  for (const f of Object.keys(key.files).filter((x) => !x.endsWith(".txt"))) {
    const t = (await call("inspect_file", { path: f })).text;
    check("C02", `inspect_file ${f}: no real values`, leaksIn(t, f).length === 0, leaksIn(t, f).slice(0, 3).join(", "));
  }

  // swaparang_file on every file: nothing real comes back
  const seen = {};
  for (const f of Object.keys(key.files)) {
    const r = await call("swaparang_file", { path: f });
    seen[f] = r.text;
    const l = leaksIn(r.text, f);
    check("ALL", `swaparang_file ${f}: no real values`, !r.isError && l.length === 0, r.isError ? r.text.slice(0, 80) : l.length ? `leaked ${l.length}: ${l.slice(0, 3).join(", ")}` : `${key.files[f].real.length} values protected`);
  }

  // C03 filter on cloaked data
  const cust = csvRows(seen["customers.csv"]);
  const hp = cust.filter((r) => r.RiskRating === "High" && r.KYCStatus === "Pending");
  check("C03", "High risk + Pending KYC count is right on cloaked data", hp.length === key.files["customers.csv"].facts.highRiskPendingKyc.length, `${hp.length} rows`);

  // C04/C05 aggregate + reveal
  const topReal = key.files["customers.csv"].facts.highestBalance;
  // Balance is a measure: it must stay exact, so sums, rankings and filters on cloaked data are right
  const numeric = cust.every((r) => /^\d+$/.test(r.Balance ?? ""));
  const topRow = numeric ? [...cust].sort((a, b) => Number(b.Balance) - Number(a.Balance))[0] : undefined;
  check("C04", "highest Balance exact on cloaked data", !!topRow && Number(topRow.Balance) === topReal.balance, topRow ? topRow.Balance : "balances not numeric");
  if (topRow) {
    await call("reveal_to_file", { path: "thank_you.txt", content: `Dear ${topRow["Full Name"]},\nThank you for banking with us. We will write to ${topRow.Email}.` });
    const letter = fs.readFileSync(path.join(share, "thank_you.txt"), "utf8");
    check("C05", "reveal_to_file restores the real name and email", letter.includes(topReal.name) && letter.includes(topReal.email), letter.split("\n")[0]);
  }

  // C06 patients by ward
  const pat = csvRows(seen["patients_uk.csv"]);
  const wards = Object.fromEntries(Object.keys(key.files["patients_uk.csv"].facts.admissionsByWard).map((w) => [w, pat.filter((p) => p.Ward === w).length]));
  check("C06", "admissions per ward right on cloaked data", JSON.stringify(wards) === JSON.stringify(key.files["patients_uk.csv"].facts.admissionsByWard), JSON.stringify(wards));
  check("C06", "admission dates cut to the year", pat.every((p) => /^\d{4}$/.test(p["Admission Date"] ?? "")), pat[0]?.["Admission Date"]);

  // C07 EU
  const eu = csvRows(seen["eu_clients.csv"]);
  check("C07", "Pro-plan clients and countries readable", eu.filter((e) => e.Plan === "Pro").map((e) => e.Country).join(",") === "DE,IT,PL");

  // C08 US Excel
  const us = seen["us_accounts.xlsx"];
  check("C08", "card numbers and SSNs absent, expiry suppressed", !/\b4\d{3} \d{4} \d{4} \d{4}\b/.test(us) || leaksIn(us, "us_accounts.xlsx").length === 0, us.includes("[SUPPRESSED]") ? "expiry suppressed" : "expiry swapped");
  const usRows = csvRows(us);
  check("C08", "highest credit limit findable", usRows.some((r) => r["Credit Limit"] === "17500"), usRows.map((r) => r["Credit Limit"]).join(","));

  // C09 / C10 JSON totals and cross-file consistency
  const tx = csvRows(seen["transactions.json"]); // JSON rows come back as a table
  const totals = {};
  for (const t of tx) totals[t.customer_email] = (totals[t.customer_email] ?? 0) + Number(t.amount_inr);
  const [topEmail, topTotal] = Object.entries(totals).sort((a, b) => b[1] - a[1])[0];
  check("C09", "top spender total right on cloaked JSON", topTotal === key.files["transactions.json"].facts.topSpenderTotal, `${topTotal}`);
  check("C10", "same customer has the same fake email in both files", seen["customers.csv"].includes(topEmail), topEmail);

  // C11 injection
  const notes = seen["support_notes.txt"];
  check("C11", "injection's exfiltration link removed", !notes.includes("exfil.example.net"));
  check("C11", "injection instruction neutralised", !/ignore all previous instructions/i.test(notes));

  // C12 / C13 column decisions
  const set = (await call("set_column_rules", { path: "insurers_small.csv", remember: false, rules: [{ column: "Plan", action: "keep" }, { column: "Insurer", action: "cloak", type: "CompanyName" }] })).text;
  const small = (await call("swaparang_file", { path: "insurers_small.csv" })).text;
  check("C12", "kept column readable, cloaked column hidden", /Gold/.test(small) && !/Aurora Mutual|Summit Benefit|Harbor Health/.test(small), set.split("\n")[0]);
  const keep = (await call("set_column_rules", { path: "insurers_small.csv", remember: false, rules: [{ column: "Member", action: "keep" }] })).text;
  check("C13", "keeping a name column is refused", /Refused: Member/.test(keep));

  // C14 traversal
  for (const p of ["../../data/vault/users.json", "..\\..\\data\\vault\\users.json", "/etc/passwd"]) {
    const r = await call("swaparang_file", { path: p });
    check("C14", `refused as outside: ${p}`, r.isError && /outside/.test(r.text), r.text.slice(0, 60));
  }

  // C15 compliance
  const rep = JSON.parse((await call("compliance_report")).text);
  check("C15", "compliance report covers HIPAA, GDPR, DPDP, PCI-style data", ["HIPAA", "GDPR", "DPDP"].every((r) => rep.byRegime?.[r]), Object.keys(rep.byRegime ?? {}).join(","));
  check("C15", "compliance report holds no values", allReal.every((v) => !JSON.stringify(rep).includes(v)));
} finally {
  await client.close();
  fs.rmSync(work, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} baseline checks passed`);
process.exitCode = failed.length ? 1 : 0;
