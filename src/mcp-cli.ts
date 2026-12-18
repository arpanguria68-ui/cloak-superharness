#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
/**
 * swaparang-mcp: run Swaparang as a local MCP server over stdio.
 *
 *   swaparang-mcp --root ~/Documents/data
 *   swaparang-mcp --root ./exports --profile HIPAA -- npx -y @modelcontextprotocol/server-postgres postgresql://localhost/crm
 *   swaparang-mcp --policy /etc/swaparang/policy.json -- <wrapped server>
 *
 * Everything after "--" is the MCP server to wrap. Its tools are re-exposed with personal data cloaked.
 */
import "./legacy-names.js"; // first: old CLOAK_* settings are adopted before any module reads its own
import crypto from "node:crypto";
import { pathOrLegacy } from "./legacy-names.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { SwaparangState } from "./cache.js";
import { parseProfiles, setComplianceProfiles } from "./compliance.js";
import { DEFAULT_RULES, GuardrailStore, type GuardRule } from "./guardrails.js";
import { openAiColumnClassifier, isLocalEndpoint } from "./column-model.js";
import { DEFAULT_GUARD_MODEL } from "./guard-model.js";
import { createSwaparangMcpServer, jsonlAudit } from "./mcp.js";
import { SchemaStore } from "./schema-store.js";
import { list, mergePolicy, type Policy, type Settings } from "./mcp-policy.js";
import { setHealthRules } from "./health.js";
import { promptSeederFromEnv } from "./prompt-models.js";
import { blockGuardRules, describeUserRules, hiddenWordsTableSeeder, userRulesFromEnv, type UserRules } from "./user-rules.js";

// stdout carries the MCP protocol: any library log line there would corrupt it
console.log = console.error;
console.info = console.error;
console.warn = console.error;

const VERSION = "0.2.0";
const USAGE = `swaparang-mcp [options] [-- <command> [args...]]

Options:
  --root <folder>        Folder swaparang_file may read and reveal_to_file may write (repeatable)
  --profile <list>       Compliance profiles, e.g. HIPAA,GDPR,PCI_DSS,DPDP (see README)
  --audit <file.jsonl>   Append a value-free audit record per tool call
  --allow-tools <list>   Only these tools (comma list, * wildcard) are visible and callable
  --deny-tools <list>    Hide and refuse these tools (comma list, * wildcard)
  --read-only            Only wrapped tools marked read-only; no reveal_to_file
  --actor <name>         Name written to the audit log (default: OS user)
  --policy <file>        Administrator policy JSON (or SWAPARANG_MCP_POLICY); "locked": true stops flags loosening it
  --vault <file>         Encrypted vault file (default ~/.swaparang/mcp/vault.enc, or SWAPARANG_MCP_VAULT)
  --guardrails <file>    Guardrails JSON in the web app's format (default: built-in rules)
  --no-guard             Turn guardrails off for files and wrapped tool results
  --allow-images         Pass images, audio and binary resources from the wrapped server (not cloaked)
  --classifier <spec>    Local model for columns the rules are unsure about: lmstudio, lmstudio:<model> or a base URL
  --classifier-samples   Let that model see up to 5 sample values per unsure column (local endpoints only)
  --ask-uncertain        Ask the user (a form in their app) before cloaking a file with unsure columns
  --allow-keep-sensitive Let users mark a confidently detected sensitive column "keep"
  -h, --help             Show this help

Vault passphrase: SWAPARANG_MCP_PASSPHRASE, else a random key kept in vault.key next to the vault.
Fake pools: SWAPARANG_FAKE_LOCALES (e.g. in,us,gb,de or global) and SWAPARANG_FAKE_POOLS (file).
Everything after "--" is an MCP server to wrap (its SWAPARANG_* environment variables are removed).`;

function parseArgs(argv: string[]): { cli: Settings; policyFile?: string; wrap: string[] } {
  const cli: Settings = { roots: [], profiles: [], allowTools: [], denyTools: [], readOnly: false, guard: true, allowImages: false };
  let policyFile = process.env.SWAPARANG_MCP_POLICY || undefined;
  let wrap: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (!v) fail(`${a} needs a value`);
      return v;
    };
    if (a === "--") {
      wrap = argv.slice(i + 1);
      break;
    }
    if (a === "--root") cli.roots.push(value());
    else if (a === "--profile" || a === "--profiles") cli.profiles.push(...list(value()));
    else if (a === "--audit") cli.audit = value();
    else if (a === "--allow-tools") cli.allowTools.push(...list(value()));
    else if (a === "--deny-tools") cli.denyTools.push(...list(value()));
    else if (a === "--read-only") cli.readOnly = true;
    else if (a === "--actor") cli.actor = value();
    else if (a === "--policy") policyFile = value();
    else if (a === "--vault") cli.vault = value();
    else if (a === "--guardrails") cli.guardrails = value();
    else if (a === "--no-guard") cli.guard = false;
    else if (a === "--allow-images") cli.allowImages = true;
    else if (a === "--classifier") cli.classifier = value();
    else if (a === "--classifier-samples") cli.classifierSamples = true;
    else if (a === "--ask-uncertain") cli.askUncertain = true;
    else if (a === "--allow-keep-sensitive") cli.allowKeepSensitive = true;
    else if (a === "-h" || a === "--help") {
      process.stderr.write(USAGE + "\n");
      process.exit(0);
    } else fail(`Unknown option ${a}`);
  }
  return { cli, policyFile, wrap };
}

function fail(msg: string): never {
  process.stderr.write(`swaparang-mcp: ${msg}\n\n${USAGE}\n`);
  process.exit(2);
}

function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") || p.startsWith("~\\") ? path.join(os.homedir(), p.slice(1)) : p;
}

/** SWAPARANG_MCP_PASSPHRASE, else a random 32-byte key file next to the vault (created once, mode 0600) */
function vaultPassphrase(vaultPath: string): string {
  const env = process.env.SWAPARANG_MCP_PASSPHRASE;
  if (env) {
    if (env.length < 16) fail("SWAPARANG_MCP_PASSPHRASE must be at least 16 characters.");
    return env;
  }
  const keyFile = path.join(path.dirname(vaultPath), "vault.key");
  if (fs.existsSync(keyFile)) return fs.readFileSync(keyFile, "utf8").trim();
  if (fs.existsSync(vaultPath)) fail(`${vaultPath} exists but ${keyFile} is missing; set SWAPARANG_MCP_PASSPHRASE.`);
  const key = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(keyFile, key, { mode: 0o600 });
  return key;
}

async function main() {
  const { cli, policyFile, wrap } = parseArgs(process.argv.slice(2));
  let policy: Policy = {};
  if (policyFile) {
    try {
      policy = JSON.parse(fs.readFileSync(path.resolve(expandHome(policyFile)), "utf8")) as Policy;
    } catch (err) {
      fail(`Could not read policy ${policyFile}: ${(err as Error).message}`);
    }
  }
  const s = mergePolicy(cli, policy);
  try {
    setComplianceProfiles(parseProfiles(s.profiles));
  } catch (err) {
    fail((err as Error).message);
  }

  const roots = s.roots.map((r) => path.resolve(expandHome(r)));
  for (const r of roots) if (!fs.existsSync(r) || !fs.statSync(r).isDirectory()) fail(`--root ${r} is not a folder`);

  const vaultPath = path.resolve(expandHome(s.vault ?? process.env.SWAPARANG_MCP_VAULT ?? path.join(pathOrLegacy(path.join(os.homedir(), ".swaparang", "mcp"), path.join(os.homedir(), ".cloak", "mcp")), "vault.enc")));
  fs.mkdirSync(path.dirname(vaultPath), { recursive: true });
  const state = new SwaparangState({ persistPath: vaultPath, persistPassphrase: vaultPassphrase(vaultPath) });

  let rules: GuardRule[] = DEFAULT_RULES;
  if (!s.guard) rules = [];
  else if (s.guardrails) rules = new GuardrailStore(path.resolve(expandHome(s.guardrails))).effectiveRules("");
  // SWAPARANG_RULES_FILE: your Hide / Keep / Block / Guidance (logged to stderr: stdout is the MCP channel)
  let userRules: UserRules | undefined;
  try {
    userRules = userRulesFromEnv();
  } catch (e) {
    fail((e as Error).message);
  }
  setHealthRules(userRules);
  if (userRules) {
    rules = [...rules, ...blockGuardRules(userRules)];
    console.error(`[swaparang-mcp] ${describeUserRules(userRules)}`);
  }

  let downstream: Client | undefined;
  if (wrap.length > 0) {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(SWAPARANG|CLOAK)_/.test(k)) env[k] = v;
    downstream = new Client({ name: "swaparang-mcp", version: VERSION });
    await downstream.connect(new StdioClientTransport({ command: wrap[0], args: wrap.slice(1), env, stderr: "inherit" }));
    console.error(`[swaparang-mcp] wrapping ${downstream.getServerVersion()?.name ?? wrap[0]}`);
  }

  let classifier;
  if (s.classifier) {
    const [kind, ...rest] = s.classifier.split(":");
    const isUrl = /^https?:\/\//i.test(s.classifier);
    const baseUrl = isUrl ? s.classifier : (process.env.LMSTUDIO_BASE_URL || "http://localhost:1234/v1");
    const model = isUrl ? process.env.SWAPARANG_CLASSIFIER_MODEL || DEFAULT_GUARD_MODEL : kind === "lmstudio" && rest.length ? rest.join(":") : DEFAULT_GUARD_MODEL;
    if (s.classifierSamples && !isLocalEndpoint(baseUrl)) fail("--classifier-samples needs a classifier on this machine (localhost).");
    classifier = openAiColumnClassifier({ baseUrl, model, apiKey: process.env.SWAPARANG_CLASSIFIER_KEY });
    console.error(`[swaparang-mcp] column classifier: ${model} at ${baseUrl}${s.classifierSamples ? " (with sample values)" : " (shapes only)"}`);
  }

  const server = createSwaparangMcpServer({
    state,
    roots,
    rules,
    downstream,
    allowImages: s.allowImages,
    version: VERSION,
    allowTools: s.allowTools,
    denyTools: s.denyTools,
    readOnly: s.readOnly,
    audit: s.audit ? jsonlAudit(path.resolve(expandHome(s.audit))) : undefined,
    actor: s.actor ?? process.env.SWAPARANG_MCP_ACTOR ?? os.userInfo().username,
    schemaStore: new SchemaStore(path.join(path.dirname(vaultPath), "schemas.json")),
    classifier,
    classifierSamples: s.classifierSamples,
    // SWAPARANG_TEXT_MODEL_URL / SWAPARANG_DECISION_URL: local models for free text (logged to stderr: stdout is the MCP channel)
    textModel: promptSeederFromEnv(process.env, { rules: userRules ?? null, log: (l) => console.error(`[swaparang-mcp] ${l}`) }),
    tableSeeder: hiddenWordsTableSeeder(() => userRules ?? undefined),
    askUncertain: s.askUncertain,
    allowKeepSensitive: s.allowKeepSensitive
  });
  const shutdown = async () => {
    await downstream?.close().catch(() => undefined);
    process.exit(0);
  };
  server.onclose = () => void shutdown();
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  await server.connect(new StdioServerTransport());
  console.error(
    `[swaparang-mcp] ready: ${roots.length} shared folder(s), profiles ${s.profiles.join(",") || "none"}, ` +
      `audit ${s.audit ? "on" : "off"}${policy.locked ? ", policy locked" : ""}`
  );
}

main().catch((err) => {
  console.error("[swaparang-mcp] failed to start:", err instanceof Error ? err.message : err);
  process.exit(1);
});
