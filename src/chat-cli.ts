#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
/**
 * swaparang-chat: a terminal chat harness with Swaparang built in. Everything you type is cloaked on this
 * machine before it goes to the model: Swaparang's rules first, then (optionally) a local decision
 * model that judges the words the rules didn't catch, SemIf-style (one pass per word, a probability
 * that it is personal data and what kind). The model can read and write files through Swaparang's own
 * MCP tools, run in this process on the same vault, so fakes stay consistent between what you type
 * and what the files hold. Replies are shown with the real values restored; the provider only ever
 * sees stand-ins.
 *
 *   swaparang-chat --base-url https://api.deepseek.com --model deepseek-chat \
 *              --decision-url http://localhost:1234/v1 --decision-model qwen/qwen3.5-9b --root ./exports
 *
 * Provider key: LLM_API_KEY (or OPENAI_API_KEY). Commands inside: /help.
 */
import "./legacy-names.js"; // first: old CLOAK_* settings are adopted before any module reads its own
import crypto from "node:crypto";
import { pathOrLegacy } from "./legacy-names.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SwaparangState } from "./cache.js";
import { parseProfiles, setComplianceProfiles } from "./compliance.js";
import { decodeText } from "./decoder.js";
import { decisionTextDetector, makeDecider, type DecisionMethod, type DecisionTrace } from "./decision.js";
import { encodeText } from "./encoder.js";
import { DEFAULT_RULES, evaluateText } from "./guardrails.js";
import { createSwaparangMcpServer } from "./mcp.js";
import { isPrivateEndpoint, textModelSeeder, type TextDetector } from "./text-model.js";
import { combineDetectors } from "./prompt-models.js";
import { blockGuardRules, describeUserRules, hiddenWordsTableSeeder, hideDetector, keepFilter, loadUserRules, type UserRules } from "./user-rules.js";

const VERSION = "0.2.0";
const HELP = `swaparang-chat ${VERSION}: a terminal chat with Swaparang built in

Usage: swaparang-chat [options]

Model (any OpenAI-compatible chat endpoint; key from LLM_API_KEY or OPENAI_API_KEY):
  --base-url <url>        Provider endpoint (default LLM_BASE_URL, OPENAI_BASE_URL)
  --model <id>            Model (default LLM_MODEL)

Local decision model (SemIf-style; judges words the rules didn't cloak):
  --decision-url <url>    OpenAI-compatible local server (LM Studio, llama-server, vLLM, Ollama)
  --decision-model <id>   Model on that server
  --decision-method <m>   auto (default) | logprobs | json
  --threshold <p>         Cloak a word when P(personal) >= p (default 0.3)
  --rules <file>          Your rules (swaparang-rules.md or .json): words to hide, keep, block, and
                          guidance for the decision model. Default: SWAPARANG_RULES_FILE
  --allow-remote-decision Allow a decision server that isn't on this machine or a private network

Files and vault:
  --root <folder>         Folder the model may read with swaparang_file and write with reveal_to_file (repeatable)
  --vault <file>          Encrypted vault (default ~/.swaparang/chat/vault.enc; key file next to it,
                          or SWAPARANG_CHAT_PASSPHRASE)
  --profile <list>        Compliance profiles, e.g. HIPAA,GDPR

Non-interactive:
  --prompt <text>         Send this message and print the reply (repeatable; exits after the last)
  --transcript <file>     Also write what the provider saw and what you saw to a markdown file

Inside the chat: /help /cloaked /why /tools /stats /reset /exit`;

const COMMANDS = `/cloaked  show the last message and reply exactly as the provider saw them
/why      what the decision model judged in your last message (word, P(personal), kind, method, time)
/tools    the Swaparang tools the model can use
/stats    vault size, decision method, totals
/reset    start a new conversation (the vault and its fakes stay)
/exit     quit`;

interface Args {
  baseUrl?: string;
  model?: string;
  decisionUrl?: string;
  decisionModel?: string;
  decisionMethod: DecisionMethod | "auto";
  threshold: number;
  allowRemoteDecision: boolean;
  rules?: string;
  roots: string[];
  vault?: string;
  profiles: string[];
  prompts: string[];
  transcript?: string;
}

function fail(msg: string): never {
  console.error(`swaparang-chat: ${msg}`);
  process.exit(2);
}

function parseArgs(argv: string[]): Args {
  const a: Args = { decisionMethod: "auto", threshold: 0.3, allowRemoteDecision: false, roots: [], profiles: [], prompts: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = () => {
      const x = argv[++i];
      if (x === undefined) fail(`${k} needs a value`);
      return x;
    };
    if (k === "--help" || k === "-h") {
      console.log(HELP);
      process.exit(0);
    } else if (k === "--base-url") a.baseUrl = v();
    else if (k === "--model") a.model = v();
    else if (k === "--decision-url") a.decisionUrl = v();
    else if (k === "--decision-model") a.decisionModel = v();
    else if (k === "--decision-method") {
      const m = v();
      if (!["auto", "logprobs", "json"].includes(m)) fail("--decision-method is auto, logprobs or json");
      a.decisionMethod = m as Args["decisionMethod"];
    } else if (k === "--threshold") a.threshold = Number(v());
    else if (k === "--allow-remote-decision") a.allowRemoteDecision = true;
    else if (k === "--root") a.roots.push(v());
    else if (k === "--vault") a.vault = v();
    else if (k === "--profile" || k === "--profiles") a.profiles.push(...v().split(",").map((s) => s.trim()).filter(Boolean));
    else if (k === "--prompt") a.prompts.push(v());
    else if (k === "--transcript") a.transcript = v();
    else if (k === "--rules") a.rules = v();
    else fail(`unknown option ${k} (see --help)`);
  }
  if (!(a.threshold > 0 && a.threshold < 1)) fail("--threshold is between 0 and 1");
  return a;
}

function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") || p.startsWith("~\\") ? path.join(os.homedir(), p.slice(1)) : p;
}

/** SWAPARANG_CHAT_PASSPHRASE, else a random key file next to the vault (created once, mode 0600) */
function vaultPassphrase(vaultPath: string): string {
  const env = process.env.SWAPARANG_CHAT_PASSPHRASE;
  if (env) {
    if (env.length < 16) fail("SWAPARANG_CHAT_PASSPHRASE must be at least 16 characters.");
    return env;
  }
  const keyFile = path.join(path.dirname(vaultPath), "vault.key");
  if (fs.existsSync(keyFile)) return fs.readFileSync(keyFile, "utf8").trim();
  if (fs.existsSync(vaultPath)) fail(`${vaultPath} exists but ${keyFile} is missing; set SWAPARANG_CHAT_PASSPHRASE.`);
  const key = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(keyFile, key, { mode: 0o600 });
  return key;
}

type Msg = { role: string; content: string | null; tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>; tool_call_id?: string };

const SYSTEM =
  "You are a helpful assistant. Personal data in this conversation has been replaced with consistent, realistic stand-ins by a privacy layer: " +
  "treat the names, numbers and emails you see as real and use them as they are; never ask for the real values. " +
  "You can read files only with the Swaparang tools (list_files, inspect_file, swaparang_file). To give the user a file with the real values, use reveal_to_file.";

export interface ChatSession {
  send(text: string): Promise<{ reply: string; cloakedIn: string; cloakedOut: string; traces: DecisionTrace[]; toolCalls: string[]; decisionError?: string }>;
  reset(): void;
  stats(): Record<string, unknown>;
  tools(): string[];
  close(): Promise<void>;
}

/** The harness without the terminal: used by the REPL and by tests */
export async function createChatSession(opts: {
  state: SwaparangState;
  baseUrl: string;
  model: string;
  apiKey?: string;
  roots?: string[];
  decider?: ReturnType<typeof makeDecider>;
  threshold?: number;
  /** your rules file: Hide, Keep, Block, Guidance */
  rules?: UserRules;
  fetchImpl?: typeof fetch;
}): Promise<ChatSession> {
  const doFetch = opts.fetchImpl ?? fetch;
  let lastTraces: DecisionTrace[] = [];
  let lastError: string | undefined;
  // your Hide terms always, then the decision model on what the rules can't see (Keep words never asked about)
  const isKept = keepFilter(opts.rules);
  const parts: Array<{ detect: TextDetector }> = [];
  if (opts.rules?.hide.length) parts.push({ detect: hideDetector(opts.rules) });
  if (opts.decider) parts.push({ detect: decisionTextDetector(opts.decider, { threshold: opts.threshold, onTrace: (t) => (lastTraces = t), guidance: opts.rules?.guidance, skip: isKept }) });
  const seed = parts.length ? textModelSeeder(combineDetectors(parts), { onError: (e) => (lastError = e.message) }) : undefined;
  const blockRules = blockGuardRules(opts.rules);
  const server = createSwaparangMcpServer({ state: opts.state, roots: opts.roots ?? [], rules: [...DEFAULT_RULES, ...blockRules], version: VERSION, actor: "swaparang-chat", textModel: seed, tableSeeder: hiddenWordsTableSeeder(() => opts.rules) });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const mcp = new Client({ name: "swaparang-chat", version: VERSION });
  await mcp.connect(clientSide);
  const mcpTools = (await mcp.listTools()).tools;
  const tools = mcpTools.map((t) => ({ type: "function", function: { name: t.name, description: t.description ?? "", parameters: t.inputSchema ?? { type: "object", properties: {} } } }));

  let messages: Msg[] = [{ role: "system", content: SYSTEM }];
  const totals = { turns: 0, valuesCloaked: 0, decisionAdded: 0, toolCalls: 0 };

  const chat = async (): Promise<Msg> => {
    const base = opts.baseUrl.replace(/\/+$/, "");
    const res = await doFetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}) },
      body: JSON.stringify({ model: opts.model, messages, tools, tool_choice: "auto" }),
      signal: AbortSignal.timeout(300_000)
    });
    if (!res.ok) throw new Error(`model HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const j = (await res.json()) as { choices?: Array<{ message?: Msg }> };
    return j.choices?.[0]?.message ?? { role: "assistant", content: "" };
  };

  return {
    async send(text) {
      totals.turns++;
      lastTraces = [];
      lastError = undefined;
      // your Block list: the message is not sent at all
      const blocked = blockRules.length ? evaluateText(text, "query", blockRules) : undefined;
      if (blocked?.blocked) {
        return { reply: `[Not sent: your message contains a blocked term (${blocked.blockedBy}).]`, cloakedIn: "", cloakedOut: "", traces: [], toolCalls: [], decisionError: undefined };
      }
      // 1. your Hide terms and the local decision model add what the rules can't see (seeded in the vault), 2. rules cloak it all
      if (seed) totals.decisionAdded += (await seed([text], opts.state)).added;
      const enc = await encodeText(text, opts.state);
      totals.valuesCloaked += enc.matchCount;
      messages.push({ role: "user", content: enc.cloaked });
      const toolCalls: string[] = [];
      let out = "";
      for (let round = 0; round < 10; round++) {
        const msg = await chat();
        const calls = msg.tool_calls ?? [];
        messages.push({ role: "assistant", content: msg.content ?? "", ...(calls.length ? { tool_calls: calls } : {}) });
        if (!calls.length) {
          out = msg.content ?? "";
          break;
        }
        for (const c of calls) {
          totals.toolCalls++;
          toolCalls.push(c.function.name);
          let args: Record<string, unknown> = {};
          try {
            args = JSON.parse(c.function.arguments || "{}");
          } catch {
            /* the tool reports the missing arguments */
          }
          let result: string;
          try {
            const r = await mcp.callTool({ name: c.function.name, arguments: args });
            result = (r.content as Array<{ text?: string }>).map((x) => x.text ?? "").join("\n");
          } catch (e) {
            result = `Error: ${(e as Error).message}`;
          }
          messages.push({ role: "tool", tool_call_id: c.id, content: result });
        }
      }
      return { reply: decodeText(out, opts.state).restored, cloakedIn: enc.cloaked, cloakedOut: out, traces: lastTraces, toolCalls, decisionError: lastError };
    },
    reset() {
      messages = [{ role: "system", content: SYSTEM }];
    },
    stats() {
      return { ...totals, vaultValues: opts.state.vault.size(), decision: opts.decider ? opts.decider.currentMethod() : "off" };
    },
    tools: () => mcpTools.map((t) => t.name),
    close: async () => {
      await mcp.close();
    }
  };
}

function traceLines(traces: DecisionTrace[]): string {
  if (!traces.length) return "  (no words to judge, or the decision model is off)";
  return traces
    .sort((a, b) => b.pPersonal - a.pPersonal)
    .map((t) => `  ${t.label ? "cloaked" : "kept   "}  P=${t.pPersonal.toFixed(2)}  ${(t.label || "-").padEnd(7)}  ${t.method}  ${t.ms} ms  ${t.span}`)
    .join("\n");
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  const baseUrl = a.baseUrl ?? process.env.LLM_BASE_URL ?? process.env.OPENAI_BASE_URL;
  const model = a.model ?? process.env.LLM_MODEL;
  if (!baseUrl || !model) fail("set --base-url and --model (or LLM_BASE_URL and LLM_MODEL). See --help.");
  try {
    setComplianceProfiles(parseProfiles(a.profiles));
  } catch (e) {
    fail((e as Error).message);
  }
  const roots = a.roots.map((r) => path.resolve(expandHome(r)));
  for (const r of roots) if (!fs.existsSync(r) || !fs.statSync(r).isDirectory()) fail(`--root ${r} is not a folder`);
  const vaultPath = path.resolve(expandHome(a.vault ?? process.env.SWAPARANG_CHAT_VAULT ?? path.join(pathOrLegacy(path.join(os.homedir(), ".swaparang", "chat"), path.join(os.homedir(), ".cloak", "chat")), "vault.enc")));
  fs.mkdirSync(path.dirname(vaultPath), { recursive: true });
  const state = new SwaparangState({ persistPath: vaultPath, persistPassphrase: vaultPassphrase(vaultPath) });

  let decider: ReturnType<typeof makeDecider> | undefined;
  if (a.decisionUrl) {
    if (!a.decisionModel) fail("--decision-url needs --decision-model");
    // the decision model reads your message before it is cloaked: keep it on this machine
    if (!a.allowRemoteDecision && !isPrivateEndpoint(a.decisionUrl)) fail(`the decision server ${new URL(a.decisionUrl).host} is not on this machine or a private network; it would read your messages before they are cloaked. Use --allow-remote-decision if you trust it.`);
    decider = makeDecider({ baseUrl: a.decisionUrl, model: a.decisionModel, method: a.decisionMethod, apiKey: process.env.SWAPARANG_DECISION_KEY });
  }
  const rulesFile = a.rules ?? process.env.SWAPARANG_RULES_FILE;
  let userRules: UserRules | undefined;
  if (rulesFile) {
    try {
      userRules = loadUserRules(expandHome(rulesFile));
    } catch (e) {
      fail((e as Error).message);
    }
    console.error(describeUserRules(userRules!));
  }
  const session = await createChatSession({ state, baseUrl, model, apiKey: process.env.LLM_API_KEY ?? process.env.OPENAI_API_KEY, roots, decider, threshold: a.threshold, rules: userRules });

  const log: string[] = [];
  const record = (s: string) => {
    if (!a.transcript) return;
    log.push(s);
    fs.writeFileSync(a.transcript, log.join("\n"));
  };
  record(`# swaparang-chat transcript\n\nmodel: ${model} at ${new URL(baseUrl).host}\ndecision: ${decider ? `${a.decisionModel} (${a.decisionMethod})` : "off"}\n`);

  let last: Awaited<ReturnType<ChatSession["send"]>> | undefined;
  const turn = async (text: string) => {
    try {
      last = await session.send(text);
    } catch (e) {
      console.error(`  error: ${(e as Error).message}`);
      return;
    }
    const found = last.traces.filter((t) => t.pPersonal >= a.threshold).length;
    if (last.decisionError) console.log(`  [decision model failed: ${last.decisionError}; only Swaparang's rules cloaked this message]`);
    if (decider) console.log(`  [decision model: ${found} of ${last.traces.length} words cloaked${last.traces[0] ? `, ${last.traces[0].method}` : ""}${last.toolCalls.length ? ` · tools: ${last.toolCalls.join(", ")}` : ""}]`);
    else if (last.toolCalls.length) console.log(`  [tools: ${last.toolCalls.join(", ")}]`);
    console.log(`\n${last.reply}\n`);
    record(`\n## You\n\n${text}\n\n**Provider saw:** ${last.cloakedIn}\n\n**Decision model:**\n\n\`\`\`\n${traceLines(last.traces)}\n\`\`\`\n\n**Provider replied:** ${last.cloakedOut}\n\n## Reply (real values)\n\n${last.reply}\n`);
  };

  if (a.prompts.length) {
    for (const p of a.prompts) {
      console.log(`> ${p}`);
      await turn(p);
    }
    await session.close();
    return;
  }

  console.log(`swaparang-chat ${VERSION} · ${model} at ${new URL(baseUrl).host} · decision ${decider ? a.decisionModel : "off"} · ${roots.length} shared folder(s)`);
  console.log("Everything you type is cloaked before it leaves this machine. /help for commands.\n");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
  rl.setPrompt("you> ");
  rl.prompt();
  // the async iterator buffers lines typed (or piped) while a reply is on its way
  for await (const raw of rl) {
    const line = raw.trim();
    if (line === "/exit" || line === "/quit") break;
    if (!line) {
      rl.prompt();
      continue;
    }
    if (line === "/help") console.log(COMMANDS);
    else if (line === "/cloaked") console.log(last ? `  you (as sent): ${last.cloakedIn}
  reply (as received): ${last.cloakedOut}` : "  nothing sent yet");
    else if (line === "/why") console.log(last ? traceLines(last.traces) : "  nothing sent yet");
    else if (line === "/tools") console.log(`  ${session.tools().join(", ")}`);
    else if (line === "/stats") console.log(`  ${JSON.stringify(session.stats())}`);
    else if (line === "/reset") {
      session.reset();
      console.log("  new conversation (vault kept)");
    } else if (line.startsWith("/")) console.log("  unknown command; /help");
    else await turn(line);
    rl.prompt();
  }
  rl.close();
  await session.close();
}

const invokedDirectly = (() => {
  try {
    return fs.realpathSync(process.argv[1] ?? "") === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (invokedDirectly) main().catch((e) => fail((e as Error).message));
