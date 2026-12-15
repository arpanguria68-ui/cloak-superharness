#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
/**
 * swaparang-gateway: Swaparang's gateway in one terminal command. No web app, no account.
 *
 *   swaparang-gateway            first run: pick a provider and paste its API key; then the gateway starts
 *   swaparang-gateway add        add or replace a provider (OpenAI, Anthropic, Gemini, OpenRouter, ...)
 *
 * The provider key is checked against the provider, stored encrypted on this computer, and never
 * shown again. The gateway prints a local address and a Swaparang key (swp_...) to paste into any harness
 * that speaks the OpenAI or Anthropic API (Claude Code, Cursor, Codex CLI, SDKs, n8n...). Everything
 * the harness sends is cloaked before it reaches the provider, and replies come back with the real
 * values restored.
 */
import "./legacy-names.js"; // first: old CLOAK_* settings are adopted before any module reads its own
import crypto from "node:crypto";
import { pathOrLegacy } from "./legacy-names.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import express from "express";
import { SwaparangState, hmacKey } from "./cache.js";
import { decisionTextDetector, makeDecider } from "./decision.js";
import { mountGateway } from "./gateway.js";
import { mountChatPage } from "./gateway-page.js";
import { GatewayStore, validateBaseUrl, type ConnectionKind, type PublicConnection } from "./gateway-store.js";
import { classifyInjectionWithLmStudio } from "./guard-model.js";
import { DEFAULT_RULES } from "./guardrails.js";
import { decisionModelFromEnv, promptSeederFromEnv } from "./prompt-models.js";
import { systemNoteFromEnv } from "./system-note.js";
import type { TextDetector } from "./text-model.js";
import { blockGuardRules, describeUserRules, loadUserRules, type UserRules } from "./user-rules.js";

const VERSION = "0.2.0";
const OWNER = { id: "local", role: "admin" } as const;

export interface ProviderPreset {
  id: string;
  label: string;
  kind: ConnectionKind;
  baseUrl: string;
  /** true: a key is required; false: optional (local servers, other endpoints) */
  needsKey: boolean;
  keyUrl?: string;
}

/** Providers offered in the setup. All speak the OpenAI API; Anthropic is also passed through natively. */
export const PROVIDERS: ProviderPreset[] = [
  { id: "openai", label: "OpenAI", kind: "openai", baseUrl: "https://api.openai.com/v1", needsKey: true, keyUrl: "https://platform.openai.com/api-keys" },
  { id: "anthropic", label: "Anthropic (Claude)", kind: "anthropic", baseUrl: "https://api.anthropic.com/v1", needsKey: true, keyUrl: "https://console.anthropic.com/settings/keys" },
  { id: "gemini", label: "Google Gemini", kind: "custom", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", needsKey: true, keyUrl: "https://aistudio.google.com/apikey" },
  { id: "openrouter", label: "OpenRouter (many models, one key)", kind: "custom", baseUrl: "https://openrouter.ai/api/v1", needsKey: true, keyUrl: "https://openrouter.ai/keys" },
  { id: "groq", label: "Groq", kind: "custom", baseUrl: "https://api.groq.com/openai/v1", needsKey: true, keyUrl: "https://console.groq.com/keys" },
  { id: "mistral", label: "Mistral", kind: "custom", baseUrl: "https://api.mistral.ai/v1", needsKey: true, keyUrl: "https://console.mistral.ai/api-keys" },
  { id: "deepseek", label: "DeepSeek", kind: "custom", baseUrl: "https://api.deepseek.com/v1", needsKey: true, keyUrl: "https://platform.deepseek.com/api_keys" },
  { id: "xai", label: "xAI (Grok)", kind: "custom", baseUrl: "https://api.x.ai/v1", needsKey: true, keyUrl: "https://console.x.ai" },
  { id: "nvidia", label: "NVIDIA (build.nvidia.com)", kind: "custom", baseUrl: "https://integrate.api.nvidia.com/v1", needsKey: true, keyUrl: "https://build.nvidia.com" },
  { id: "ollama", label: "Ollama on this computer", kind: "custom", baseUrl: "http://127.0.0.1:11434/v1", needsKey: false },
  { id: "lmstudio", label: "LM Studio on this computer", kind: "custom", baseUrl: "http://127.0.0.1:1234/v1", needsKey: false },
  { id: "other", label: "Another OpenAI-compatible service", kind: "custom", baseUrl: "", needsKey: false }
];

// ---------------------------------------------------------------------------------------------
// Where everything is kept: ~/.swaparang/gateway (or --dir / SWAPARANG_GATEWAY_HOME)
// ---------------------------------------------------------------------------------------------

export interface GatewayHome {
  dir: string;
  store: GatewayStore;
  /** vault salt and passphrase (random, created once, mode 0600) */
  salt: string;
  vaultPass: string;
}

export interface ParkedProvider {
  connection: PublicConnection;
  /** the local Swaparang key for this provider */
  key: string;
}

function secretFile(file: string, bytes = 32): string {
  if (fs.existsSync(file)) return fs.readFileSync(file, "utf8").trim();
  const v = crypto.randomBytes(bytes).toString("hex");
  fs.writeFileSync(file, v, { mode: 0o600 });
  return v;
}

export function defaultHome(env = process.env): string {
  return env.SWAPARANG_GATEWAY_HOME?.trim() || env.CLOAK_GATEWAY_HOME?.trim() || pathOrLegacy(path.join(os.homedir(), ".swaparang", "gateway"), path.join(os.homedir(), ".cloak", "gateway"));
}

export function openHome(dir: string): GatewayHome {
  fs.mkdirSync(dir, { recursive: true });
  const store = new GatewayStore(path.join(dir, "gateway.json"));
  return { dir, store, salt: secretFile(path.join(dir, "salt")), vaultPass: secretFile(path.join(dir, "vault.key")) };
}

/**
 * Local Swaparang keys, one per provider. The gateway itself keeps only their hashes; the keys are kept
 * here so the banner can show them on every start. Same protection as gateway.key in this folder,
 * which unlocks the provider keys themselves.
 */
const keysFile = (home: GatewayHome) => path.join(home.dir, "local-keys.json");
function readLocalKeys(home: GatewayHome): Record<string, string> {
  try {
    return JSON.parse(fs.readFileSync(keysFile(home), "utf8")) as Record<string, string>;
  } catch {
    return {};
  }
}
function writeLocalKeys(home: GatewayHome, keys: Record<string, string>) {
  fs.writeFileSync(keysFile(home), JSON.stringify(keys, null, 2), { mode: 0o600 });
}

/** Providers parked here, each with its working local key (keys revoked elsewhere are dropped) */
export function parkedProviders(home: GatewayHome): ParkedProvider[] {
  const keys = readLocalKeys(home);
  const out: ParkedProvider[] = [];
  for (const c of home.store.listConnections(OWNER)) {
    const key = keys[c.id];
    if (key && home.store.verifyKey(key)?.connectionId === c.id) out.push({ connection: c, key });
  }
  return out;
}

/** Park a provider: store its key encrypted and make a local Swaparang key for it. Same name replaces. */
export function addProvider(home: GatewayHome, input: { preset: ProviderPreset; apiKey?: string; model: string; baseUrl?: string; name?: string }): ParkedProvider {
  const name = (input.name ?? input.preset.label.replace(/\s*\(.*\)$/, "")).slice(0, 60);
  const keys = readLocalKeys(home);
  for (const old of home.store.listConnections(OWNER).filter((c) => c.name.toLowerCase() === name.toLowerCase())) {
    home.store.deleteConnection(OWNER, old.id);
    delete keys[old.id];
  }
  const connection = home.store.addConnection(OWNER, {
    kind: input.preset.kind,
    name,
    baseUrl: input.baseUrl ?? input.preset.baseUrl,
    apiKey: input.apiKey ?? "",
    defaultModel: input.model
  });
  const { secret } = home.store.createKey(OWNER, { name: `${name} (terminal)`, connectionId: connection.id, rateLimit: 600 });
  keys[connection.id] = secret;
  writeLocalKeys(home, keys);
  return { connection, key: secret };
}

export function removeProvider(home: GatewayHome, name: string): boolean {
  const keys = readLocalKeys(home);
  const hits = home.store.listConnections(OWNER).filter((c) => c.name.toLowerCase() === name.trim().toLowerCase());
  for (const c of hits) {
    home.store.deleteConnection(OWNER, c.id);
    delete keys[c.id];
  }
  writeLocalKeys(home, keys);
  return hits.length > 0;
}

/** Pick another model for a parked provider (its API key and local key stay as they are) */
export async function changeModel(home: GatewayHome, name: string, io: Io, fetchImpl: typeof fetch = fetch): Promise<ParkedProvider | undefined> {
  const p = parkedProviders(home).find((x) => x.connection.name.toLowerCase() === name.trim().toLowerCase());
  if (!p) return undefined;
  const conn = home.store.getConnection(p.connection.id)!;
  const apiKey = home.store.upstreamApiKey(conn);
  const listed = await checkProvider(conn.baseUrl, conn.kind, apiKey, fetchImpl);
  io.say(`${conn.name} now uses ${conn.defaultModel}.`);
  let model = await pickModel(io, listed.ok ? listed.models : []);
  for (let m = 1; m <= 3; m++) {
    io.say("Sending a short test message...");
    const t = await testChat(conn.baseUrl, conn.kind, apiKey, model, fetchImpl);
    if (t.ok) {
      io.say("OK: the service answered.");
      break;
    }
    if (t.reason === "model" && m < 3) {
      io.say(`${t.message}. Pick another model.`);
      model = await pickModel(io, listed.ok ? listed.models : []);
      continue;
    }
    io.say(`Note: ${t.message}. Saving anyway; check it later.`);
    break;
  }
  const connection = home.store.setDefaultModel(OWNER, conn.id, model);
  io.say(`Saved: ${conn.name} uses ${model}. Your local key is unchanged.`);
  return { connection, key: p.key };
}

/** A new local key for a provider (the old one stops working) */
export function newLocalKey(home: GatewayHome, name: string): ParkedProvider | undefined {
  const c = home.store.listConnections(OWNER).find((x) => x.name.toLowerCase() === name.trim().toLowerCase());
  if (!c) return undefined;
  for (const k of home.store.listKeys(OWNER).filter((x) => x.connectionId === c.id)) home.store.revokeKey(OWNER, k.id);
  const { secret } = home.store.createKey(OWNER, { name: `${c.name} (terminal)`, connectionId: c.id, rateLimit: 600 });
  const keys = readLocalKeys(home);
  keys[c.id] = secret;
  writeLocalKeys(home, keys);
  return { connection: c, key: secret };
}

// ---------------------------------------------------------------------------------------------
// Checking a key and listing models
// ---------------------------------------------------------------------------------------------

export type ModelCheck = { ok: true; models: string[] } | { ok: false; refused: boolean; message: string };

export async function checkProvider(baseUrl: string, kind: ConnectionKind, apiKey: string, fetchImpl: typeof fetch = fetch): Promise<ModelCheck> {
  const headers: Record<string, string> = {};
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  if (kind === "anthropic" && apiKey) {
    headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
  }
  try {
    const r = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/models`, { headers, signal: AbortSignal.timeout(10_000) });
    if (r.status === 401 || r.status === 403) return { ok: false, refused: true, message: `the provider refused this key (HTTP ${r.status})` };
    if (!r.ok) return { ok: false, refused: false, message: `the model list answered HTTP ${r.status}` };
    const j = (await r.json()) as { data?: Array<{ id?: string }>; models?: Array<{ id?: string; name?: string }> };
    const ids = (j.data ?? j.models ?? []).map((m) => String((m as { id?: string }).id ?? (m as { name?: string }).name ?? "")).filter(Boolean);
    return { ok: true, models: [...new Set(ids)] };
  } catch (e) {
    const err = e as Error & { cause?: { code?: string } };
    return { ok: false, refused: false, message: `couldn't reach ${new URL(baseUrl).host} (${err.cause?.code ?? err.message})` };
  }
}

export type ChatTest = { ok: true } | { ok: false; reason: "key" | "model" | "other"; message: string };

/** One short chat message: proves the key and the model name work (no token limit: some models refuse one) */
export async function testChat(baseUrl: string, kind: ConnectionKind, apiKey: string, model: string, fetchImpl: typeof fetch = fetch): Promise<ChatTest> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  if (kind === "anthropic" && apiKey) {
    headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
  }
  try {
    const r = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model, messages: [{ role: "user", content: "Reply with the word OK." }] }),
      signal: AbortSignal.timeout(120_000)
    });
    if (r.ok) return { ok: true };
    const text = (await r.text()).slice(0, 400);
    let detail = text;
    try {
      const j = JSON.parse(text) as { error?: { message?: string } | string; detail?: string; message?: string };
      detail = (typeof j.error === "string" ? j.error : j.error?.message) ?? j.detail ?? j.message ?? text;
    } catch {
      // not JSON
    }
    if (r.status === 401 || r.status === 403) return { ok: false, reason: "key", message: `the service refused this key (HTTP ${r.status})` };
    if (r.status === 404 || /model[^.]*(not found|does not exist|unknown|invalid|not available)|(unknown|invalid) model/i.test(detail)) {
      return { ok: false, reason: "model", message: `The service doesn't offer "${model}"` };
    }
    return { ok: false, reason: "other", message: `the test message failed (HTTP ${r.status}: ${detail.slice(0, 160)})` };
  } catch (e) {
    const err = e as Error & { cause?: { code?: string } };
    return { ok: false, reason: "other", message: err.name === "TimeoutError" ? "no answer to the test message within 2 minutes" : `the test message failed (${err.cause?.code ?? err.message})` };
  }
}

// ---------------------------------------------------------------------------------------------
// The setup conversation
// ---------------------------------------------------------------------------------------------

export interface Io {
  ask(question: string): Promise<string>;
  /** like ask, but what is typed is not shown */
  askSecret(question: string): Promise<string>;
  say(line?: string): void;
}

const PAGE = 15;

/** Model names compared without case, spaces, hyphens, dots or underscores */
const modelKey = (s: string) => s.toLowerCase().replace(/[\s_.\-]+/g, "");

async function pickModel(io: Io, models: string[]): Promise<string> {
  let shown = models;
  for (;;) {
    if (shown.length) {
      io.say(shown.length > PAGE ? `Models (first ${PAGE} of ${shown.length}; type part of a name to search):` : "Models:");
      shown.slice(0, PAGE).forEach((m, i) => io.say(`  ${String(i + 1).padStart(2)}. ${m}`));
    }
    const a = (await io.ask(shown.length ? "Pick a number, or type a model name: " : "Model name: ")).trim();
    if (!a) continue;
    const n = Number(a);
    if (Number.isInteger(n) && n >= 1 && n <= Math.min(PAGE, shown.length)) return shown[n - 1];
    if (models.includes(a)) return a;
    // "thinkingmachines/Inkling 2 Small" is how a site shows "thinkingmachines/inkling-2-small"
    const exact = models.filter((m) => modelKey(m) === modelKey(a));
    if (exact.length === 1) return exact[0];
    const found = models.filter((m) => modelKey(m).includes(modelKey(a)));
    if (found.length === 1) return found[0];
    if (found.length > 1) {
      shown = found;
      continue;
    }
    io.say(`Using "${a}" as the model name.`);
    return a;
  }
}

/** Ask for a provider, its key and a model; check the key; park it. */
export async function setupProvider(home: GatewayHome, io: Io, fetchImpl: typeof fetch = fetch): Promise<ParkedProvider | undefined> {
  io.say("Which AI service do you want to use?");
  PROVIDERS.forEach((p, i) => io.say(`  ${String(i + 1).padStart(2)}. ${p.label}`));
  let preset: ProviderPreset | undefined;
  while (!preset) {
    const a = (await io.ask("Number: ")).trim();
    if (!a) return undefined;
    preset = PROVIDERS[Number(a) - 1] ?? PROVIDERS.find((p) => p.id === a.toLowerCase());
    if (!preset) io.say(`Type a number from 1 to ${PROVIDERS.length}.`);
  }

  let baseUrl = preset.baseUrl;
  while (!baseUrl) {
    try {
      baseUrl = validateBaseUrl((await io.ask("Its address (usually ends in /v1): ")).trim());
    } catch (e) {
      io.say((e as Error).message);
    }
  }

  let apiKey = "";
  let models: string[] = [];
  let model = "";
  for (let attempt = 1; ; attempt++) {
    if (preset.needsKey) {
      if (attempt === 1 && preset.keyUrl) io.say(`Get a key at ${preset.keyUrl}`);
      apiKey = (await io.askSecret("Paste your API key (it stays hidden): ")).trim();
      if (!apiKey) {
        io.say("A key is needed for this service.");
        if (attempt >= 3) return undefined;
        continue;
      }
    } else {
      apiKey = (await io.askSecret("API key (press Enter if it needs none): ")).trim();
    }
    if (/\s/.test(apiKey)) {
      io.say("That key has spaces in it. Copy it again.");
      if (attempt >= 3) return undefined;
      continue;
    }
    io.say("Checking...");
    const check = await checkProvider(baseUrl, preset.kind, apiKey, fetchImpl);
    if (check.ok) {
      if (!models.length) models = check.models;
      io.say(`Connected${check.models.length ? `: ${check.models.length} models available` : ""}.`);
    } else if (check.refused) {
      io.say(`Not accepted: ${check.message}. Check the key and try again.`);
      if (attempt >= 3) return undefined;
      continue;
    }
    if (!model) model = await pickModel(io, models);
    if (!check.ok) {
      io.say(`Note: ${check.message}. Saving anyway; requests will fail until it is reachable.`);
      break;
    }
    // Some services list models without a key, so a short message is the real test of key and model
    let tested: ChatTest = { ok: true };
    for (let m = 1; m <= 3; m++) {
      io.say("Sending a short test message...");
      tested = await testChat(baseUrl, preset.kind, apiKey, model, fetchImpl);
      if (tested.ok || tested.reason !== "model" || m === 3) break;
      io.say(`${tested.message}. Pick another model.`);
      model = await pickModel(io, models);
    }
    if (tested.ok) {
      io.say("OK: the service answered.");
      break;
    }
    if (tested.reason === "key") {
      io.say(`Not accepted: ${tested.message}. Check the key and try again.`);
      if (attempt >= 3) return undefined;
      continue;
    }
    io.say(`Note: ${tested.message}. Saving anyway; check it later.`);
    break;
  }

  const parked = addProvider(home, { preset, apiKey, model, baseUrl });
  io.say(`Saved ${parked.connection.name} (${model}). The API key is stored encrypted in ${home.dir}.`);
  return parked;
}

// ---------------------------------------------------------------------------------------------
// The gateway server
// ---------------------------------------------------------------------------------------------

export interface TerminalGatewayOpts {
  env?: NodeJS.ProcessEnv;
  /** your rules file (default SWAPARANG_RULES_FILE, else swaparang-rules.md in the gateway folder) */
  rulesFile?: string;
  textDetector?: TextDetector;
  log?: (line: string) => void;
  onRequest?: Parameters<typeof mountGateway>[1]["onRequest"];
}

export function loadRules(home: GatewayHome, file?: string, env = process.env): UserRules | undefined {
  const f = file ?? env.SWAPARANG_RULES_FILE?.trim() ?? "";
  if (f) return loadUserRules(f);
  const local = pathOrLegacy(path.join(home.dir, "swaparang-rules.md"), path.join(home.dir, "cloak-rules.md"));
  return fs.existsSync(local) ? loadUserRules(local) : undefined;
}

/** The saved vault: the same real value gets the same stand-in after a restart */
function openVault(home: GatewayHome, owner: string = OWNER.id): SwaparangState {
  return new SwaparangState({ salt: hmacKey(home.salt, `gateway:${owner}`), persistPath: path.join(home.dir, "vault.enc"), persistPassphrase: home.vaultPass });
}

/**
 * Stop hiding a word that was wrongly saved as private (e.g. a model took "two-line" for a name).
 * Returns how many saved entries were dropped. A running gateway keeps its copy until restarted.
 */
export function forgetWord(home: GatewayHome, word: string): number {
  return openVault(home).vault.forget(word);
}

export function createTerminalGateway(home: GatewayHome, opts: TerminalGatewayOpts = {}) {
  const env = opts.env ?? process.env;
  const rules = loadRules(home, opts.rulesFile, env);
  if (rules) opts.log?.(describeUserRules(rules));
  const guard = [...DEFAULT_RULES, ...blockGuardRules(rules)];
  const vaults = new Map<string, SwaparangState>();
  const vaultFor = (owner: string) => {
    let st = vaults.get(owner);
    if (!st) {
      st = openVault(home, owner);
      vaults.set(owner, st);
    }
    return st;
  };
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "100mb" }));
  mountChatPage(app);
  mountGateway(app, {
    store: home.store,
    baseSalt: () => home.salt,
    rulesFor: () => guard,
    classify: classifyInjectionWithLmStudio,
    ownerExists: () => true,
    vaultFor,
    textModel: promptSeederFromEnv(env, { rules: rules ?? null, textDetector: opts.textDetector, log: opts.log }),
    onRequest: opts.onRequest,
    keyHelp: "Use the swp_ key swaparang-gateway printed when it started (swaparang-gateway list shows it).",
    showSent: true,
    systemNote: systemNoteFromEnv(env) ?? null
  });
  return app;
}

// ---------------------------------------------------------------------------------------------
// swaparang-gateway check: the decision model alone, each service alone, then both together
// ---------------------------------------------------------------------------------------------

const SAMPLE = "Write a two-line reminder for haruka tanaka (haruka.t@example.com) about Tuesday's call.";
const SAMPLE_PRIVATE = ["haruka", "tanaka", "haruka.t@example.com"];

const secs = (t0: number) => `${((Date.now() - t0) / 1000).toFixed(1)} s`;

/** Runs the three checks and says what happened; true when everything passed */
export async function runCheck(home: GatewayHome, opts: { env?: NodeJS.ProcessEnv; message?: string; say?: (line: string) => void } = {}): Promise<boolean> {
  const env = opts.env ?? process.env;
  const say = opts.say ?? ((l: string) => console.log(l));
  const message = opts.message?.trim() || SAMPLE;
  const mustHide = opts.message?.trim() ? [] : SAMPLE_PRIVATE;
  let ok = true;

  say("1. Decision model on its own (finds names the rules miss, on this machine)");
  const d = decisionModelFromEnv(env);
  if (!d) say("   Not set up (SWAPARANG_DECISION_URL, SWAPARANG_DECISION_MODEL). Names in lower case can be missed.");
  else {
    const t0 = Date.now();
    try {
      const decide = makeDecider({ baseUrl: d.baseUrl, model: d.model, apiKey: d.apiKey, method: d.method, timeoutMs: d.timeoutMs });
      const spans = await decisionTextDetector(decide, { threshold: d.threshold, maxCandidates: d.maxWords })(message);
      say(`   ${d.model} at ${new URL(d.baseUrl).host}: ${spans.length ? `found ${spans.map((s) => `"${s.text}" (${s.label})`).join(", ")}` : "found nothing"} in ${secs(t0)}`);
    } catch (e) {
      ok = false;
      say(`   FAILED after ${secs(t0)}: ${(e as Error).message}`);
    }
  }

  const providers = parkedProviders(home);
  say("2. AI services on their own (a short test message with your key)");
  if (!providers.length) {
    say("   None yet. Run: swaparang-gateway add");
    return false;
  }
  for (const p of providers) {
    const conn = home.store.getConnection(p.connection.id)!;
    const t0 = Date.now();
    const t = await testChat(conn.baseUrl, conn.kind, home.store.upstreamApiKey(conn), conn.defaultModel);
    if (!t.ok) ok = false;
    say(`   ${conn.name} (${conn.defaultModel}): ${t.ok ? "OK" : `FAILED: ${t.message}`} in ${secs(t0)}`);
  }

  say("3. Together: a message through the gateway");
  const app = createTerminalGateway(home, { env });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const local = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  // watch what goes to the services (and only that), to show it
  const realFetch = globalThis.fetch;
  const bases = providers.map((p) => p.connection.baseUrl.replace(/\/+$/, ""));
  const outgoing: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (bases.some((b) => url.startsWith(b)) && typeof init?.body === "string") outgoing.push(init.body);
    return realFetch(input, init);
  }) as typeof fetch;
  try {
    say(`   You send:          ${message}`);
    for (const p of providers) {
      outgoing.length = 0;
      const t0 = Date.now();
      const r = await realFetch(`${local}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${p.key}` },
        body: JSON.stringify({ model: "default", messages: [{ role: "user", content: message }] })
      });
      const j = (await r.json().catch(() => ({}))) as { choices?: Array<{ message?: { content?: string } }>; error?: { message?: string } };
      const seen = outgoing
        .map((b) => {
          try {
            const m = (JSON.parse(b) as { messages?: Array<{ content?: unknown }> }).messages?.at(-1)?.content;
            return typeof m === "string" ? m : JSON.stringify(m);
          } catch {
            return "";
          }
        })
        .filter(Boolean)
        .join(" | ");
      say(`   ${p.connection.name} receives: ${seen || "(nothing)"}`);
      if (!r.ok) {
        ok = false;
        say(`   FAILED (HTTP ${r.status}): ${j.error?.message ?? ""} (${secs(t0)})`);
        continue;
      }
      say(`   You get back:      ${(j.choices?.[0]?.message?.content ?? "").replace(/\s+/g, " ").slice(0, 300)}`);
      const leaked = mustHide.filter((s) => seen.toLowerCase().includes(s.toLowerCase()));
      if (leaked.length) {
        ok = false;
        say(`   FAILED: ${p.connection.name} saw ${leaked.map((s) => `"${s}"`).join(", ")}${d ? "" : " (set up the decision model for names in lower case)"} (${secs(t0)})`);
      } else say(`   ${mustHide.length ? "PASS: nothing private reached the service" : "Done"} (${secs(t0)})`);
    }
  } finally {
    globalThis.fetch = realFetch;
    server.close();
  }
  say(ok ? "\nAll checks passed." : "\nSome checks failed (see above).");
  return ok;
}

/** The address other machines use: the codespace's forwarded URL when running in GitHub Codespaces */
export function publicBase(port: number, env = process.env): string | undefined {
  const name = env.CODESPACE_NAME?.trim();
  const domain = env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN?.trim();
  return name && domain ? `https://${name}-${port}.${domain}` : undefined;
}

// ---------------------------------------------------------------------------------------------
// What to paste into a harness
// ---------------------------------------------------------------------------------------------

export function harnessSetup(base: string, p: ParkedProvider, platform = process.platform): string {
  const win = platform === "win32";
  const set = (k: string, v: string) => (win ? `$env:${k}="${v}"` : `export ${k}="${v}"`);
  const c = p.connection;
  return [
    `${c.name}  (model: ${c.defaultModel})`,
    `  Address (OpenAI style):  ${base}/v1`,
    `  Address (Anthropic):     ${base}`,
    `  API key:                 ${p.key}`,
    `  Model:                   default  (or any model name this service offers)`,
    ``,
    `  Claude Code:`,
    `    ${set("ANTHROPIC_BASE_URL", base)}`,
    `    ${set("ANTHROPIC_AUTH_TOKEN", p.key)}`,
    `    claude`,
    `  Cursor, Open WebUI, n8n, LangChain and other OpenAI-style apps:`,
    `    Base URL ${base}/v1, API key above, model "default"`,
    `  Python:`,
    `    OpenAI(base_url="${base}/v1", api_key="${p.key}")`
  ].join("\n");
}

// ---------------------------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------------------------

const HELP = `swaparang-gateway ${VERSION}: Swaparang's privacy gateway in your terminal

Park your AI provider's API key here once. Swaparang gives you a local address and key to paste
into any harness; everything sent is cloaked before it reaches the provider.

Usage:
  swaparang-gateway                 Start the gateway (asks for a provider the first time)
  swaparang-gateway add             Add or replace a provider
  swaparang-gateway list            Show parked providers and their local keys
  swaparang-gateway check [text]    Test the decision model, each provider, and both together
                                (shows exactly what the provider receives)
  swaparang-gateway model <name>    Pick another model for a provider (keys stay the same)
  swaparang-gateway new-key <name>  Replace a provider's local key (the old one stops working)
  swaparang-gateway remove <name>   Forget a provider and its key
  swaparang-gateway forget <word>   Stop hiding a word that was wrongly saved as private
                                (restart the gateway afterwards if it is running)

Options:
  --port <n>      Port (default 8788, or PORT)
  --host <addr>   Address to listen on (default 127.0.0.1: this computer only)
  --dir <folder>  Where keys are kept (default ~/.swaparang/gateway, or SWAPARANG_GATEWAY_HOME)
  --rules <file>  Your words to hide, keep and block (default swaparang-rules.md in that folder)

Optional local model for names the rules miss: SWAPARANG_DECISION_URL and SWAPARANG_DECISION_MODEL
(see README).`;

function terminalIo(): Io & { close(): void } {
  let muted = false;
  const out = new Writable({
    write(chunk, enc, cb) {
      if (!muted) process.stdout.write(chunk, enc as BufferEncoding);
      cb();
    }
  });
  const rl = readline.createInterface({ input: process.stdin, output: out, terminal: !!process.stdin.isTTY });
  rl.on("SIGINT", () => {
    process.stdout.write("\n");
    process.exit(130);
  });
  return {
    ask: (q) => rl.question(q),
    async askSecret(q) {
      process.stdout.write(q);
      muted = true;
      try {
        return await rl.question("");
      } finally {
        muted = false;
        process.stdout.write("\n");
      }
    },
    say: (line = "") => console.log(line),
    close: () => rl.close()
  };
}

function parseArgs(argv: string[]) {
  const a: { cmd?: string; arg?: string; port?: number; host?: string; dir?: string; rules?: string; help?: boolean } = {};
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    const next = () => {
      const n = argv[++i];
      if (n === undefined) throw new Error(`${v} needs a value`);
      return n;
    };
    if (v === "--port") a.port = Number(next());
    else if (v === "--host") a.host = next();
    else if (v === "--dir") a.dir = next();
    else if (v === "--rules") a.rules = next();
    else if (v === "-h" || v === "--help" || v === "help") a.help = true;
    else if (v.startsWith("-")) throw new Error(`Unknown option ${v}. See --help.`);
    else if (!a.cmd) a.cmd = v;
    else a.arg = a.arg ? `${a.arg} ${v}` : v;
  }
  return a;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.help) return console.log(HELP);
  const home = openHome(a.dir ?? defaultHome());
  const cmd = a.cmd ?? "start";

  if (cmd === "list") {
    const list = parkedProviders(home);
    if (!list.length) return console.log("No providers yet. Run: swaparang-gateway add");
    for (const p of list) console.log(`${p.connection.name}: ${p.connection.defaultModel}, key ${p.key}`);
    return;
  }
  if (cmd === "model") {
    if (!a.arg) throw new Error("Say which provider, e.g. swaparang-gateway model NVIDIA");
    const io = terminalIo();
    try {
      if (!(await changeModel(home, a.arg, io))) console.log(`No provider called ${a.arg}. See: swaparang-gateway list`);
    } finally {
      io.close();
    }
    return;
  }
  if (cmd === "check") {
    const passed = await runCheck(home, { message: a.arg });
    process.exit(passed ? 0 : 1);
  }
  if (cmd === "forget") {
    if (!a.arg) throw new Error('Say which word, e.g. swaparang-gateway forget "two-line"');
    const n = forgetWord(home, a.arg);
    return console.log(
      n
        ? `"${a.arg}" is no longer hidden. If the gateway is running, restart it so it stops too.`
        : `"${a.arg}" isn't saved as private, so there is nothing to forget.`
    );
  }
  if (cmd === "remove" || cmd === "new-key") {
    if (!a.arg) throw new Error(`Say which provider, e.g. swaparang-gateway ${cmd} OpenAI`);
    if (cmd === "remove") return console.log(removeProvider(home, a.arg) ? `Removed ${a.arg}.` : `No provider called ${a.arg}.`);
    const p = newLocalKey(home, a.arg);
    return console.log(p ? `New key for ${p.connection.name}: ${p.key}\nUpdate it in your harness; the old one no longer works.` : `No provider called ${a.arg}.`);
  }
  if (cmd !== "start" && cmd !== "add") throw new Error(`Unknown command ${cmd}. See --help.`);

  if (cmd === "add" || !parkedProviders(home).length) {
    const io = terminalIo();
    try {
      if (cmd === "start") io.say("Welcome to Swaparang. First, connect the AI service you use.\n");
      for (;;) {
        const p = await setupProvider(home, io);
        if (!p) throw new Error("Nothing was saved.");
        const more = (await io.ask("\nAdd another service? (y/N): ")).trim().toLowerCase();
        if (!more.startsWith("y")) break;
        io.say();
      }
    } finally {
      io.close();
    }
    if (cmd === "add") return console.log("\nStart the gateway with: swaparang-gateway");
  }

  const port = a.port ?? Number(process.env.PORT || 8788);
  const host = a.host ?? "127.0.0.1";
  const app = createTerminalGateway(home, {
    rulesFile: a.rules,
    log: (l) => console.log(`[swaparang] ${l}`),
    onRequest: (i) => {
      const t = new Date().toTimeString().slice(0, 8);
      const name = home.store.getConnection(home.store.verifyKeyById(i.keyId)?.connectionId ?? "")?.name ?? "?";
      console.log(i.blocked ? `${t}  ${name}  not sent: ${i.blocked}` : `${t}  ${name}  ${i.replaced} value${i.replaced === 1 ? "" : "s"} hidden  ${i.ms} ms${i.stream ? "  (stream)" : ""}`);
    }
  });
  const server = app.listen(port, host, () => {
    const shown = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
    const pub = publicBase(port);
    const base = pub ?? `http://${shown.includes(":") ? `[${shown}]` : shown}:${port}`;
    console.log(`\nCloak gateway is running at ${base}\n`);
    console.log(`Chat in a browser: open ${base} and paste your key.\n`);
    if (pub) console.log(`In this codespace: set port ${port} to Public (Ports tab) so harnesses outside can reach it.\nEvery request still needs the swp_ key.\n`);
    for (const p of parkedProviders(home)) console.log(`${harnessSetup(base, p)}\n`);
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") console.log(`Listening on ${host}: other machines can reach it with the key.\n`);
    console.log("Leave this window open while you work. Each request is listed below. Ctrl+C stops it.\n");
  });
  server.on("error", (e: NodeJS.ErrnoException) => {
    console.error(e.code === "EADDRINUSE" ? `Port ${port} is busy. Try: swaparang-gateway --port ${port + 1}` : e.message);
    process.exit(1);
  });
  const stop = () => {
    home.store.flush();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

const invokedDirectly = (() => {
  try {
    return fs.realpathSync(process.argv[1] ?? "") === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (invokedDirectly) {
  main().catch((e) => {
    console.error(`swaparang-gateway: ${(e as Error).message}`);
    process.exit(1);
  });
}
