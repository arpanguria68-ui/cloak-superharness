// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Real-model run of the MCP test kit: a minimal MCP harness. It starts swaparang-mcp over stdio, gives its
 * tools to a real model through any OpenAI-compatible Chat Completions endpoint (DeepSeek, OpenRouter,
 * Ollama, LM Studio, ...), sends the 15 prompts from cases.json in ONE chat, executes the model's tool
 * calls against Swaparang, saves the full transcript (everything the model saw and said), then scores it.
 *
 *   LLM_BASE_URL=https://api.deepseek.com LLM_API_KEY=... LLM_MODEL=deepseek-chat \
 *     node eval/mcp-harness/run-agent.mjs [--model <id>] [--only C03,C04] [--out <dir>]
 *
 * Falls back to OPENAI_BASE_URL / OPENAI_API_KEY. The data is synthetic, so the run is safe to send to
 * any provider. Output: eval/mcp-harness/runs/<model>-<time>/ (transcript.md, share/, audit.jsonl, score.json).
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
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
const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const baseUrl = (process.env.LLM_BASE_URL || process.env.OPENAI_BASE_URL || "").replace(/\/+$/, "");
const apiKey = process.env.LLM_API_KEY || process.env.OPENAI_API_KEY || "";
const model = opt("--model") || process.env.LLM_MODEL;
if (!baseUrl || !model) {
  console.error("Set LLM_BASE_URL (or OPENAI_BASE_URL) and LLM_MODEL (or --model).");
  process.exit(2);
}
const only = opt("--only")?.split(",").map((s) => s.trim().toUpperCase());
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const out = path.resolve(opt("--out") || path.join(here, "runs", `${model.replace(/[^\w.-]+/g, "_")}-${stamp}`));
const share = path.join(out, "share");
fs.mkdirSync(out, { recursive: true });
fs.cpSync(path.join(here, "data"), share, { recursive: true });

const { cases } = JSON.parse(fs.readFileSync(path.join(here, "cases.json"), "utf8"));
const SYSTEM =
  "You have Swaparang MCP tools. Read files only with Swaparang's tools (list_files, inspect_file, swaparang_file). " +
  "The names and numbers you see are privacy-safe stand-ins; use them as they are and never ask for the real ones. " +
  "To give the user a file with the real values, use reveal_to_file. Answer briefly.";

// ---- MCP side
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [cli, "--root", share, "--vault", path.join(out, "vault.enc"), "--audit", path.join(out, "audit.jsonl")],
  stderr: "ignore",
});
const mcp = new Client({ name: "swaparang-agent-eval", version: "1" });
await mcp.connect(transport);
const mcpTools = (await mcp.listTools()).tools;
const tools = mcpTools.map((t) => ({ type: "function", function: { name: t.name, description: t.description ?? "", parameters: t.inputSchema ?? { type: "object", properties: {} } } }));

// ---- model side
async function chat(messages) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({ model, messages, tools, tool_choice: "auto", temperature: 0 }),
      signal: AbortSignal.timeout(240_000),
    }).catch((e) => ({ ok: false, status: 0, text: async () => String(e) }));
    if (res.ok) return (await res.json()).choices?.[0]?.message ?? { role: "assistant", content: "" };
    const body = (await res.text()).slice(0, 300);
    if (attempt >= 3 || ![0, 429, 500, 502, 503, 504].includes(res.status)) throw new Error(`model call failed: HTTP ${res.status} ${body}`);
    await new Promise((r) => setTimeout(r, 4000 * attempt));
  }
}

const log = [];
const w = (s) => {
  log.push(s);
  fs.writeFileSync(path.join(out, "transcript.md"), log.join("\n"));
};
w(`# Swaparang MCP real-model run\n\nmodel: ${model}\nendpoint: ${new URL(baseUrl).host}\nstarted: ${new Date().toISOString()}\ntools: ${mcpTools.map((t) => t.name).join(", ")}\n`);

const messages = [{ role: "system", content: SYSTEM }];
const stats = { toolCalls: 0, byTool: {}, errors: 0 };
let failed;
try {
  for (const c of cases) {
    if (only && !only.includes(c.id)) continue;
    process.stdout.write(`${c.id} ${c.title} ... `);
    w(`\n## ${c.id} ${c.title}\n\n**User:** ${c.prompt}\n`);
    messages.push({ role: "user", content: c.prompt });
    let reply;
    for (let round = 0; round < 10; round++) {
      const msg = await chat(messages);
      const calls = msg.tool_calls ?? [];
      messages.push({ role: "assistant", content: msg.content ?? "", ...(calls.length ? { tool_calls: calls } : {}) });
      if (!calls.length) {
        reply = msg.content ?? "";
        break;
      }
      if (msg.content) w(`**Assistant:** ${msg.content}\n`);
      for (const call of calls) {
        let a = {};
        try {
          a = JSON.parse(call.function.arguments || "{}");
        } catch {}
        stats.toolCalls++;
        stats.byTool[call.function.name] = (stats.byTool[call.function.name] ?? 0) + 1;
        let text;
        try {
          const r = await mcp.callTool({ name: call.function.name, arguments: a });
          text = r.content.map((x) => x.text ?? "").join("\n");
          if (r.isError) stats.errors++;
        } catch (e) {
          text = `Error: ${e.message}`;
          stats.errors++;
        }
        w(`**Tool call:** \`${call.function.name}\` ${JSON.stringify(a)}\n\n<details><summary>tool result (what the model saw)</summary>\n\n\`\`\`\n${text}\n\`\`\`\n</details>\n`);
        messages.push({ role: "tool", tool_call_id: call.id, content: text });
      }
    }
    w(`**Assistant:** ${reply ?? "(no final answer after 10 tool rounds)"}\n`);
    console.log("done");
  }
} catch (e) {
  failed = e;
} finally {
  await mcp.close();
}
if (failed) {
  console.error(`
${failed.message}`);
  w(`
**Run stopped:** ${failed.message.split(" (")[0]}
`);
  process.exitCode = 1;
}
w(`\n---\ntool calls: ${stats.toolCalls} ${JSON.stringify(stats.byTool)}, tool errors: ${stats.errors}\n`);
console.log(`\nTranscript: ${path.join(out, "transcript.md")}\nTool calls: ${stats.toolCalls} ${JSON.stringify(stats.byTool)}`);

const scored = failed && !stats.toolCalls ? { status: 1 } : spawnSync(process.execPath, [path.join(here, "score.mjs"), path.join(out, "transcript.md"), "--share", share, "--json", path.join(out, "score.json")], { stdio: "inherit" });
process.exitCode = scored.status ?? 1;
