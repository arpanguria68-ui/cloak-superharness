// SPDX-License-Identifier: AGPL-3.0-only
// Demo: plays the part of an AI client talking to swaparang-mcp, which wraps the sample CRM server.
// Prints what the model sees next to what the CRM receives (the CRM's own log lines go to stderr).
//   node examples/mcp-demo.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const work = fs.mkdtempSync(path.join(os.tmpdir(), "swaparang-mcp-demo-"));
fs.writeFileSync(path.join(work, "loans.csv"), "LoanId,Borrower,Email,Amount\nL-100,Aarav Sharma,aarav.sharma@acmecorp.in,500000\nL-101,Rohan Verma,rohan.v@example.com,275000\n");

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(here, "..", "node_modules", "tsx", "dist", "cli.mjs"), path.join(here, "..", "src", "mcp-cli.ts"),
    "--root", work, "--vault", path.join(work, "vault.enc"), "--", process.execPath, path.join(here, "sample-crm-server.mjs")],
  stderr: "inherit"
});
const model = new Client({ name: "demo-model", version: "1.0.0" });
await model.connect(transport);
const show = (title, r) => console.log(`\n=== ${title} ===\n${r.content.map((c) => c.text ?? `<${c.type}>`).join("\n")}`);
try {
  console.log("Tools the model sees:", (await model.listTools()).tools.map((t) => t.name).join(", "));
  const list = await model.callTool({ name: "list_customers", arguments: {} });
  show("Model sees: list_customers", list);
  const fake = JSON.parse(list.content[0].text)[0]["Full Name"];
  show(`Model asks get_customer("${fake}")`, await model.callTool({ name: "get_customer", arguments: { name: fake } }));
  show("Model sees: swaparang_file loans.csv", await model.callTool({ name: "swaparang_file", arguments: { path: "loans.csv" } }));
  show("Model saves a letter with reveal_to_file", await model.callTool({ name: "reveal_to_file", arguments: { path: "letter.txt", content: `Dear ${fake}, your loan L-100 is approved.` } }));
  console.log(`\n=== letter.txt on disk (real values, never sent to the model) ===\n${fs.readFileSync(path.join(work, "letter.txt"), "utf8")}`);
} finally {
  await model.close();
  fs.rmSync(work, { recursive: true, force: true });
}
