// SPDX-License-Identifier: AGPL-3.0-only
import "./legacy-names.js"; // first: old CLOAK_* settings are adopted before any module reads its own
import { AccessRequests } from "./access-requests.js";
import { pathOrLegacy } from "./legacy-names.js";
import { mountLegal } from "./legal.js";
import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import multer from "multer";
import { rateLimit } from "express-rate-limit";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BatchJobManager, DatasetStore } from "./batch.js";
import { LoginThrottle, RequestLimiter, SESSION_COOKIE, SessionStore, UserStore, clearedSessionCookie, readCookie, sessionCookie, type SessionUser } from "./auth.js";
import { SwaparangState, hmacKey } from "./cache.js";
import { openAiColumnClassifier, type ColumnClassifier } from "./column-model.js";
import { mountMcpHttp } from "./mcp-http.js";
import { mountOAuth } from "./oauth.js";
import { INVITE_COOKIE, OIDC_COOKIE, clearedInviteCookie, clearedOidcCookie, inviteCookie, oidcCookie, oidcFromEnv, type OidcConfig } from "./oidc.js";
import { decideSignIn, inviteMatches, inviteToken, signupPolicyFromEnv, ssoProvidersFromEnv, type SsoProvider } from "./sso.js";
import { ownerGateFromEnv } from "./owner-gate.js";
import { runFor } from "./fair-turn.js";
import { SchemaStore } from "./schema-store.js";
import { SwaparangEngine } from "./engine.js";
import { decodeAnswer, decodePayload, decodeValue } from "./decoder.js";
import { ingestAnyInput, serializeToCsv, writeXlsxBuffer } from "./formats.js";
import { getLangfuseEnvStatus, traceGatewayCallWithLangfuse, tracePipelineWithLangfuse, traceRoundtripWithLangfuse } from "./langfuse.js";
import { getLangSmithEnvStatus, traceGatewayCallWithLangSmith, tracePipelineWithLangSmith, traceRoundtripWithLangSmith } from "./langsmith.js";
import { GatewayTraffic, overview, summarize, type GatewayCall } from "./gateway-traffic.js";
import { tooMuchText } from "./limits.js";
import { DEFAULT_RULES, GuardrailStore, guardRequest, guardResponse, mergeReports, DETECTORS, evaluateText, validateRules, validateUserRules, applyModelGuards, modelCheckText, type GuardRule, type GuardScope } from "./guardrails.js";
import { DEFAULT_GUARD_MODEL, classifyInjectionWithLmStudio, guardModelStatus, warmGuardModel, type InjectionClassifier } from "./guard-model.js";
import { ModelUnavailableError, textModelSeeder, type TextDetector, type TextModelSeeder } from "./text-model.js";
import { promptSeederFromEnv } from "./prompt-models.js";
import { reviewQueueFromEnv, judgeConfigFromEnv, judgeItem, judgeSeesClear, knownPersonal, trainingRows, ocrRows, statusOf, type ReviewStatus } from "./review-queue.js";
import { withMisreadCapture, misreadOptionsFromEnv } from "./ocr-review.js";
import { cachedOcr, documentText, mergeRows, ocrClientFromEnv, parseImageDataUrl, type OcrClient } from "./image-cloak.js";
import { DOC_TYPES, cachedDocumentModel, documentGate, startDocumentModel, validateDocPolicy, type DocModel } from "./documents.js";
import { setHealthRules } from "./health.js";
import { blockGuardRules, blockLines, describeUserRules, hiddenWordsTableSeeder, hideDetector, hideLines, parseUserRules, rulesFromFields, toMarkdown, type UserRules } from "./user-rules.js";
import { encodeText } from "./encoder.js";
import crypto from "node:crypto";
import { MetricsStore } from "./metrics.js";
import { GatewayStore } from "./gateway-store.js";
import { mountGateway } from "./gateway.js";
import { checkLmStudioHealth, mockAllowed, pickPlaygroundModel, providerConfigError } from "./providers.js";
import { LangfuseConfig, LangSmithConfig, ProviderConfig, SheetTable, VariantId } from "./types.js";
import { runVariant1 } from "./variants/variant1.js";
import { hashRecovery, matchCode, newRecoveryCodes, newSecret, qrPath, setupUri, sixDigits } from "./two-step.js";
import { GUEST_COOKIE, GuestStore, guestEndpointError, turnstileFromEnv, verifyTurnstile, type TurnstileConfig, guestModeFromEnv, guestPricesFromEnv, runWithGuestService, type GuestSession } from "./guest.js";
import { runVariant2 } from "./variants/variant2.js";
import { runVariant3 } from "./variants/variant3.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(__dirname, "..", "public");

export const SAMPLE_CUSTOMERS_CSV = [
  "CustomerId,Full Name,Email,Phone,StreetAddress,City,State,Postcode,DateOfBirth,PAN,Salary,CompanyName,Notes",
  "CUST-1001,Aarav Sharma,aarav.sharma@acmecorp.in,+919876543210,14 MG Road,Bengaluru,Karnataka,560001,1990-04-12,ABCDE1234F,1250000,Acme Corp,Aarav Sharma requested urgent KYC review and UPI refund for aarav.sharma@acmecorp.in",
  "CUST-1002,Priya Nair,priya.nair@fintechlabs.io,+919811223344,221 Linking Road,Mumbai,Maharashtra,400050,1988-11-03,PQRSX5678K,1840000,Fintech Labs,Escalated billing ticket; PAN PQRSX5678K verified on 45329",
  "CUST-1003,Rohan Verma,rohan.verma@northstar.co,+919900112233,88 Park Street,Kolkata,West Bengal,700016,1994-07-19,LMNOP9012Q,920000,Northstar Pvt,Referred by Aarav Sharma; secondary contact +919900112233",
  "CUST-1004,Ananya Iyer,ananya.iyer@cloudpeak.in,+919740556677,45 Anna Salai,Chennai,Tamil Nadu,600002,1992-01-25,RSTUV3456M,2150000,CloudPeak,API key rotated after leak check sk-proj-99887766554433221100",
  "CUST-1005,Vikram Kulkarni,vikram.k@horizon.org,+919822334455,19 FC Road,Pune,Maharashtra,411004,1985-09-30,WXYZB7890C,1490000,Horizon Retail,Requested GSTIN update 27WXYZB7890C1Z5 for Q4 invoice",
  "CUST-1006,Meera Patel,meera.patel@vertex.in,+919898123456,12 SG Highway,Ahmedabad,Gujarat,380015,1991-06-14,GHJKL4321D,1120000,Vertex Systems,Meera Patel confirmed address update near SG Highway"
].join("\n");

export const SAMPLE_ORDERS_CSV = [
  "OrderId,CustomerId,OrderDate,AmountINR,Status,Notes",
  "ORD-501,CUST-1001,2026-10-12,48500,Flagged,High value payout for Aarav Sharma",
  "ORD-502,CUST-1002,2026-10-15,92000,Pending,Follow up with Priya Nair at priya.nair@fintechlabs.io",
  "ORD-503,CUST-1003,2026-10-18,15400,Cleared,Standard order for Rohan Verma",
  "ORD-504,CUST-1004,2026-10-20,124000,Flagged,Ananya Iyer account review",
  "ORD-505,CUST-1005,2026-10-21,31000,Cleared,GSTIN 27WXYZB7890C1Z5 attached"
].join("\n");

/** An upload that is no longer held, or that belongs to someone else (the answer is the same) */
class UploadGoneError extends Error {
  constructor() {
    super("That upload isn't here any more. Upload the file again.");
  }
}
const failStatus = (err: unknown) => (err instanceof UploadGoneError ? 404 : err instanceof ModelUnavailableError ? 503 : 500);

function parseList(raw: string | string[] | undefined): string[] {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : raw.split(",");
  return items.map((s) => s.trim()).filter(Boolean);
}

/**
 * The forwarded address of this server when it runs in GitHub Codespaces
 * (<codespace>-<port>.app.github.dev), from the variables Codespaces sets; undefined elsewhere.
 */
export function codespacesHost(env = process.env): string | undefined {
  const name = env.CODESPACE_NAME?.trim();
  const domain = env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN?.trim();
  if (!name || !domain || !/^[a-z0-9-]+$/i.test(name) || !/^[a-z0-9.-]+$/i.test(domain)) return undefined;
  return `${name}-${Number(env.PORT || 8787)}.${domain}`.toLowerCase();
}

/**
 * The address apps and connectors should use: SWAPARANG_PUBLIC_URL, else the Codespaces forwarded address
 * (its proxy sends Host: localhost, so the request can't tell us), else undefined (use the request's Host).
 */
export function publicUrl(env = process.env): string | undefined {
  const set = env.SWAPARANG_PUBLIC_URL?.trim();
  if (set) return set.replace(/\/+$/, "");
  const cs = codespacesHost(env);
  return cs ? `https://${cs}` : undefined;
}

export function createApp(opts?: {
  persistPath?: string;
  persistPassphrase?: string;
  salt?: string;
  allowedHosts?: string | string[];
  allowedOrigins?: string | string[];
  guardrailsPath?: string | null;
  /** Local-model injection classifier (tests inject a fake); defaults to LM Studio */
  injectionClassifier?: InjectionClassifier;
  /** custom model for personal data in typed prompts (tests inject one); default from SWAPARANG_TEXT_MODEL_URL */
  textDetector?: TextDetector;
  /** where the Rules page saves (null: memory only); default SWAPARANG_RULES_FILE or swaparang-rules.md next to the vault */
  rulesPath?: string | null;
  /** "off" skips login (everyone acts as a local admin); only for tests and embedded use */
  auth?: "required" | "off";
  /** sign-in through an OpenID Connect provider (tests pass one); null = off. Default: SWAPARANG_OIDC_* */
  oidc?: OidcConfig | null;
  /** sign-in providers in place of the ones from the environment (tests) */
  ssoProviders?: SsoProvider[];
  /** users file; null = memory only. Default: next to the vault, or SWAPARANG_USERS_PATH */
  usersPath?: string | null;
  /** gateway connections + internal keys file; null = memory only. Default: next to the vault, or SWAPARANG_GATEWAY_PATH */
  gatewayPath?: string | null;
  /** encrypts upstream API keys at rest; default SWAPARANG_GATEWAY_SECRET, else a key file next to the gateway file */
  gatewaySecret?: string;
  /** remote MCP at /mcp (default on) */
  mcpHttp?: boolean;
  /** where each key owner's MCP files live; default <vault dir>/workspaces, or SWAPARANG_WORKSPACE_DIR */
  workspaceDir?: string;
  /** local model for unsure columns in remote MCP; default from SWAPARANG_CLASSIFIER_URL */
  columnClassifier?: ColumnClassifier;
  /** OCR in place of the one at OCR_URL (tests pass a fake) */
  ocr?: OcrClient;
  /** local model for unclear document types; null = none. Default from SWAPARANG_DOCUMENT_MODEL */
  documentModel?: DocModel | null;
  /** public front page with a request-access form at / (SWAPARANG_LANDING; default off) */
  landing?: boolean;
  /** guest mode for signed-out visitors (default: on unless SWAPARANG_GUEST=0) */
  guest?: boolean;
  /** Cloudflare Turnstile before a new guest sandbox (default: SWAPARANG_TURNSTILE_SITE_KEY + SWAPARANG_TURNSTILE_SECRET) */
  turnstile?: TurnstileConfig | null;
}) {
  const app = express();
  app.disable("x-powered-by");
  // Behind a reverse proxy (Caddy in deploy/oracle): trust exactly that many hops, so req.ip is the real
  // client (per-client throttles) and req.secure reflects HTTPS (Secure session cookie)
  if (process.env.SWAPARANG_TRUST_PROXY) {
    const hops = Number(process.env.SWAPARANG_TRUST_PROXY);
    app.set("trust proxy", Number.isInteger(hops) && hops >= 0 ? hops : process.env.SWAPARANG_TRUST_PROXY);
  } else if (codespacesHost()) {
    app.set("trust proxy", 1); // GitHub Codespaces port forwarding: one HTTPS proxy in front
  }
  // Per-client request limit for everything (pages, API, gateway, OAuth, MCP). SWAPARANG_RATE_LIMIT_PER_MIN=0 turns it off.
  const perMinute = Number(process.env.SWAPARANG_RATE_LIMIT_PER_MIN ?? 600);
  if (Number.isFinite(perMinute) && perMinute > 0) {
    const limiter = new RequestLimiter(perMinute);
    app.use((req, res, next) => {
      if (limiter.allow(req.ip || "unknown")) return next();
      res.setHeader("Retry-After", "60");
      res.status(429).json({ error: "Too many requests. Wait a minute and try again." });
    });
  }
  // one file and no other form fields: multer builds objects from field names, and a crafted name can stall the server
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024, files: 1, fields: 0 } });

  const state = new SwaparangState({
    salt: opts?.salt,
    persistPath: opts?.persistPath ?? process.env.SWAPARANG_VAULT_PATH,
    persistPassphrase: opts?.persistPassphrase ?? process.env.SWAPARANG_VAULT_PASSPHRASE,
    persistOldPassphrase: process.env.SWAPARANG_VAULT_OLD_PASSPHRASE || undefined
  });
  const datasetStore = new DatasetStore();
  const batchManager = new BatchJobManager();
  const metricsStore = new MetricsStore(200);
  // Gateway calls (stand-in text only, in memory) for the traffic view; sent on to Langfuse / LangSmith when set up
  const traffic = new GatewayTraffic(500);
  const onGatewayCall = (call: GatewayCall) => {
    traffic.record(call);
    const lf = getLangfuseEnvStatus();
    const ls = getLangSmithEnvStatus();
    if (!(lf.enabled && lf.hasEnvKeys) && !(ls.enabled && ls.hasEnvKey)) return;
    void Promise.all([traceGatewayCallWithLangfuse(call), traceGatewayCallWithLangSmith(call)]).then(([a, b]) => {
      call.trace = { langfuse: a.traceUrl, langsmith: b.runId, error: a.error ?? b.error };
    });
  };
  // Guardrail rules persist next to the vault (Docker: /data/vault/guardrails.json); memory-only otherwise
  const vaultPath = opts?.persistPath ?? process.env.SWAPARANG_VAULT_PATH;
  const guardStore = new GuardrailStore(
    opts?.guardrailsPath === null
      ? undefined
      : opts?.guardrailsPath ?? process.env.SWAPARANG_GUARDRAILS_PATH ?? (vaultPath ? path.join(path.dirname(vaultPath), "guardrails.json") : undefined)
  );
  const classify = opts?.injectionClassifier ?? classifyInjectionWithLmStudio;
  // Optional local models for personal data in typed text (text model and/or SemIf-style decision
  // model), shared by the gateway, the Anthropic API, remote MCP and the workbench: they add to the rules
  // Your rules: the Rules page, saved as a plain file (SWAPARANG_RULES_FILE, default swaparang-rules.md next to
  // the vault). Hide / Keep / Guidance feed the seeder for typed text, Block becomes guardrails. A save
  // from the page applies at once, no restart.
  const rulesEnv = process.env.SWAPARANG_RULES_FILE?.trim();
  const rulesPath = opts?.rulesPath === null ? undefined : opts?.rulesPath ?? rulesEnv ?? (vaultPath ? pathOrLegacy(path.join(path.dirname(vaultPath), "swaparang-rules.md"), path.join(path.dirname(vaultPath), "cloak-rules.md")) : undefined);
  if (rulesEnv && opts?.rulesPath === undefined && !fs.existsSync(rulesEnv)) throw new Error(`Rules file not found: ${rulesEnv}`);
  let userRules: UserRules | undefined =
    rulesPath && fs.existsSync(rulesPath) ? parseUserRules(fs.readFileSync(rulesPath, "utf8"), path.basename(rulesPath), { allowEmpty: true }) : undefined;
  let fileGuardRules: GuardRule[] = [];
  // Review queue (SWAPARANG_REVIEW_CAPTURE=1): words the decision model was unsure about, kept encrypted
  // for an admin or a judge model to answer, then exported as fine-tuning rows (src/review-queue.ts)
  const reviewQueue = reviewQueueFromEnv(process.env, { dir: vaultPath ? path.dirname(vaultPath) : undefined });
  const judgeConfig = judgeConfigFromEnv(process.env);
  if (reviewQueue) console.log(`[swaparang] Review queue on: unsure words (P ${reviewQueue.band[0]} to ${reviewQueue.band[1]}) kept ${reviewQueue.ttlMs / 86_400_000} days${judgeConfig ? `, judge ${judgeConfig.model} (${judgeSeesClear(judgeConfig) ? "sees words" : "sees shapes only"})` : ""}`);
  const misreadOpts = reviewQueue ? misreadOptionsFromEnv(process.env) : undefined;
  const ocrBase = opts?.ocr ?? ocrClientFromEnv(process.env);
  // repeat images (a chat resends earlier ones every turn) are read once; misread capture sees first reads only
  const ocrCaptured = ocrBase && reviewQueue && misreadOpts ? withMisreadCapture(ocrBase, reviewQueue, misreadOpts) : ocrBase;
  const ocrClient = ocrCaptured ? cachedOcr(ocrCaptured, { max: Number(process.env.OCR_CACHE_IMAGES) || undefined }) : undefined;
  if (ocrBase && reviewQueue && misreadOpts) console.log("[swaparang] Review queue also keeps image lines the OCR may have misread (SWAPARANG_REVIEW_OCR=0 to stop)");
  const onDecision = reviewQueue ? (traces: Parameters<typeof reviewQueue.fromDecision>[0], text: string) => void reviewQueue.fromDecision(traces, text) : undefined;
  let seeder: TextModelSeeder | undefined;
  let firstBuild = true;
  const applyRules = (r: UserRules | undefined) => {
    seeder = promptSeederFromEnv(process.env, { textDetector: opts?.textDetector, rules: r ?? null, onDecision, log: firstBuild ? (l) => console.log(`[swaparang] ${l}`) : undefined });
    firstBuild = false;
    userRules = r;
    setHealthRules(r);
    fileGuardRules = blockGuardRules(r);
  };
  applyRules(userRules);
  if (userRules && (userRules.hide.length || userRules.keep.length || userRules.block.length || userRules.guidance)) console.log(`[swaparang] ${describeUserRules(userRules)}`);
  const saveRules = (r: UserRules) => {
    applyRules(r);
    if (!rulesPath) return;
    fs.mkdirSync(path.dirname(rulesPath), { recursive: true });
    const asJson = /\.json$/i.test(rulesPath);
    fs.writeFileSync(rulesPath, asJson ? JSON.stringify({ hide: hideLines(r), keep: r.keep, block: blockLines(r), health: r.health ?? "hide", guidance: r.guidance }, null, 2) + "\n" : toMarkdown(r));
  };
  // what kind of document an image is, and what the admin allows for it (documents.ts)
  const askDocumentModel = opts?.documentModel === null ? undefined : (opts?.documentModel ?? startDocumentModel(process.env));
  const documentModel = askDocumentModel && cachedDocumentModel(askDocumentModel);
  const documents = documentGate(() => guardStore.getDocumentPolicy(), documentModel, (e) => console.warn(`[swaparang] Document model: ${e.message}`));
  const rulesFor = (userId: string) => (fileGuardRules.length ? [...guardStore.effectiveRules(userId), ...fileGuardRules] : guardStore.effectiveRules(userId));
  // one stable entry point for the gateway, MCP and the workbench, following the rules as they are saved
  const textModel: TextModelSeeder = (texts, st) => (seeder ? seeder(texts, st) : Promise.resolve({ added: 0, failed: 0 }));
  const isModelRule = (r: GuardRule) => r.enabled && r.kind === "builtin" && r.detector === "llm_injection";
  // LM Studio loads a model on first use (can take minutes); start it early so the first request isn't the one that waits
  const warmModels = (rules: GuardRule[]) => {
    if (opts?.injectionClassifier) return;
    for (const r of rules.filter(isModelRule)) warmGuardModel(r.model);
  };
  warmModels(guardStore.getRules());

  // Accounts: admins manage users and organisation guardrails; users add personal rules on top
  const authOff = opts?.auth === "off";
  const usersPath =
    opts?.usersPath === null
      ? undefined
      : opts?.usersPath ?? process.env.SWAPARANG_USERS_PATH ?? (vaultPath ? path.join(path.dirname(vaultPath), "users.json") : undefined);
  const userStore = new UserStore(usersPath);
  // Headless first run: create the admin from the environment instead of the setup screen
  if (!authOff && userStore.count() === 0 && process.env.SWAPARANG_ADMIN_USER && process.env.SWAPARANG_ADMIN_PASSWORD) {
    userStore.create({ username: process.env.SWAPARANG_ADMIN_USER, password: process.env.SWAPARANG_ADMIN_PASSWORD, role: "admin" });
    console.log(`[swaparang] Created admin "${process.env.SWAPARANG_ADMIN_USER}" from SWAPARANG_ADMIN_USER`);
  }
  // Operator recovery: SWAPARANG_ADMIN_RESET=true applies SWAPARANG_ADMIN_PASSWORD to that admin at startup
  // (or creates it). For a forgotten password: set both, restart once, then remove SWAPARANG_ADMIN_RESET.
  if (!authOff && /^(1|true|yes)$/i.test(process.env.SWAPARANG_ADMIN_RESET ?? "") && process.env.SWAPARANG_ADMIN_USER && process.env.SWAPARANG_ADMIN_PASSWORD) {
    const existing = userStore.findByName(process.env.SWAPARANG_ADMIN_USER);
    if (existing && existing.role === "admin") {
      userStore.setPassword(existing.id, process.env.SWAPARANG_ADMIN_PASSWORD);
      if (existing.twoStep) {
        userStore.setTwoStep(existing.id, undefined);
        console.warn(`[swaparang] SWAPARANG_ADMIN_RESET: the second step of "${existing.username}" was turned off. Set it up again after signing in.`);
      }
      console.warn(`[swaparang] SWAPARANG_ADMIN_RESET: password for admin "${existing.username}" set from SWAPARANG_ADMIN_PASSWORD. Remove SWAPARANG_ADMIN_RESET now.`);
    } else if (!existing) {
      userStore.create({ username: process.env.SWAPARANG_ADMIN_USER, password: process.env.SWAPARANG_ADMIN_PASSWORD, role: "admin" });
      console.warn(`[swaparang] SWAPARANG_ADMIN_RESET: created admin "${process.env.SWAPARANG_ADMIN_USER}". Remove SWAPARANG_ADMIN_RESET now.`);
    } else {
      console.warn(`[swaparang] SWAPARANG_ADMIN_RESET ignored: "${existing.username}" is not an admin.`);
    }
  }
  // Gateway: upstream connections (real API keys, encrypted) and internal keys apps call us with
  const gatewayStore = new GatewayStore(
    opts?.gatewayPath === null
      ? undefined
      : opts?.gatewayPath ?? process.env.SWAPARANG_GATEWAY_PATH ?? (vaultPath ? path.join(path.dirname(vaultPath), "gateway.json") : undefined),
    opts?.gatewaySecret ?? process.env.SWAPARANG_GATEWAY_SECRET
  );
  // Bundled models (e.g. Ollama on the same server): registered once as an organisation connection
  if (process.env.SWAPARANG_BOOTSTRAP_LLM_URL && process.env.SWAPARANG_BOOTSTRAP_LLM_MODEL) {
    try {
      gatewayStore.ensureOrgConnection({
        name: process.env.SWAPARANG_BOOTSTRAP_LLM_NAME || "Bundled local models",
        kind: "custom",
        baseUrl: process.env.SWAPARANG_BOOTSTRAP_LLM_URL,
        defaultModel: process.env.SWAPARANG_BOOTSTRAP_LLM_MODEL
      });
    } catch (err) {
      console.warn(`[swaparang] Could not register the bundled model connection: ${(err as Error).message}`);
    }
  }

  // Per-owner vaults shared by the gateway and remote MCP (same fakes in both), persisted next to the main vault
  const dataDir = vaultPath ? path.dirname(vaultPath) : undefined;
  const vaultPass = opts?.persistPassphrase ?? process.env.SWAPARANG_VAULT_PASSPHRASE;
  const safeOwner = (o: string) => o.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "_";
  const ownerVaults = new Map<string, SwaparangState>();
  // ...and the vault behind each account's website workbench. With accounts on, nobody uses `state`:
  // whoever can use a vault can turn its stand-ins back into real values
  const workbenchVaults = new Map<string, SwaparangState>();
  const openVault = (open: Map<string, SwaparangState>, owner: string, kind: "gateway" | "workbench", name: string) => {
    let st = open.get(owner);
    if (!st) {
      const file = dataDir && vaultPass ? path.join(dataDir, "owners", safeOwner(owner), name) : undefined;
      if (file) fs.mkdirSync(path.dirname(file), { recursive: true });
      st = new SwaparangState({ salt: hmacKey(state.vault.salt, `${kind}:${owner}`), ...(file ? { persistPath: file, persistPassphrase: vaultPass } : {}) });
      open.set(owner, st);
    }
    return st;
  };
  const ownerVault = (owner: string) => openVault(ownerVaults, owner, "gateway", "vault.enc");
  const workbenchVault = (owner: string) => openVault(workbenchVaults, owner, "workbench", "workbench.enc");
  const ownerSchemas = new Map<string, SchemaStore>();
  const schemaStoreFor = (owner: string) => {
    let st = ownerSchemas.get(owner);
    if (!st) {
      st = new SchemaStore(dataDir ? path.join(dataDir, "owners", safeOwner(owner), "schemas.json") : undefined);
      ownerSchemas.set(owner, st);
    }
    return st;
  };
  const workspaceRoot = opts?.workspaceDir ?? process.env.SWAPARANG_WORKSPACE_DIR ?? (dataDir ? path.join(dataDir, "workspaces") : path.join(os.tmpdir(), "swaparang-workspaces"));
  const columnClassifier =
    opts?.columnClassifier ??
    (process.env.SWAPARANG_CLASSIFIER_URL
      ? openAiColumnClassifier({ baseUrl: process.env.SWAPARANG_CLASSIFIER_URL, model: process.env.SWAPARANG_CLASSIFIER_MODEL || DEFAULT_GUARD_MODEL, apiKey: process.env.SWAPARANG_CLASSIFIER_KEY })
      : undefined);

  // Sign-ins live next to the accounts file, so a restart or deploy does not sign everyone out
  const sessions = new SessionStore(usersPath ? path.join(path.dirname(usersPath), "sessions.json") : undefined);
  const throttle = new LoginThrottle();
  const codeThrottle = new LoginThrottle(60 * 60_000);
  const LOCAL_ADMIN: SessionUser = { id: "local", username: "local", role: "admin" };
  const userOf = (res: Response): SessionUser => res.locals.user as SessionUser;
  const requireAdmin = (_req: Request, res: Response, next: NextFunction) => {
    if (userOf(res)?.role !== "admin") {
      res.status(403).json({ error: "Only an admin can do this." });
      return;
    }
    next();
  };
  const sessionUser = (req: Request): SessionUser | undefined => {
    const token = readCookie(req.headers.cookie, SESSION_COOKIE);
    const found = userStore.get(sessions.userId(token) ?? "");
    const user = found?.disabled ? undefined : found;
    return user ? { id: user.id, username: user.username, role: user.role, ...(user.oidc ? { via: "sso" as const } : {}), ...(user.mustChangePassword ? { mustChangePassword: true } : {}), ...(user.twoStep ? { twoStep: true, recoveryLeft: user.twoStep.recovery.length } : {}) } : undefined;
  };
  /** The second step of someone whose password was right. Says what went wrong, or nothing when the code was. */
  const secondStepError = (userId: string, code: unknown): { status: number; error: string } | undefined => {
    // only the short codes can be guessed, so a lock never shuts out someone holding a recovery code
    const wait = hashRecovery(code) ? 0 : codeThrottle.lockedFor(userId);
    if (wait > 0) return { status: 429, error: `Too many wrong codes. Try again in ${wait > 90 ? `${Math.ceil(wait / 60)} minutes` : `${wait} s`}, or use a recovery code.` };
    if (userStore.useSecondStep(userId, code, (enc) => gatewayStore.decrypt(enc))) {
      codeThrottle.succeed(userId);
      return undefined;
    }
    codeThrottle.fail(userId);
    return { status: 401, error: "That code isn't right, or it was used already. Wait for the next one and try again." };
  };
  const startSession = (req: Request, res: Response, userId: string) => {
    res.setHeader("Set-Cookie", sessionCookie(sessions.create(userId), req.secure));
  };
  // Optional sign-in through an OpenID Connect provider (routes below, next to /api/auth/login)
  const oidcCfg = authOff || opts?.oidc === null ? undefined : (opts?.oidc ?? oidcFromEnv());
  // every sign-in provider (Google, GitHub, the generic OIDC one), each with its own button
  const ssoProviders: SsoProvider[] = authOff ? [] : (opts?.ssoProviders ?? ssoProvidersFromEnv(process.env, oidcCfg));
  const signup = signupPolicyFromEnv(process.env);
  if (ssoProviders.length) console.log(`[swaparang] Sign-in through ${ssoProviders.map((p) => p.id).join(", ")} (new accounts: ${signup.mode}${signup.monthlyLimit ? `, ${signup.monthlyLimit} calls a month each` : ""})`);
  // a person's monthly allowance across all their keys, and their fair share of the checks
  const ownerAllowance = (owner: string) => {
    const limit = userStore.get(owner)?.monthlyLimit ?? 0;
    return { left: gatewayStore.ownerLeft(owner, limit), limit };
  };
  const ownerGate = ownerGateFromEnv(process.env);
  const ownerActive = (userId: string) => {
    const u = userStore.get(userId);
    return !!u && !u.disabled;
  };

  // Guest mode (src/guest.ts): signed-out visitors try Swaparang in a sandbox of their own, up to a budget.
  // Each guest has their own vault, guardrails, hidden words and document policy; the organisation's
  // are never used for, or shown to, a guest.
  const accessRequests =
    !authOff && (opts?.landing ?? /^(1|true|on|yes)$/i.test(process.env.SWAPARANG_LANDING?.trim() ?? ""))
      ? new AccessRequests({
          filePath: usersPath ? path.join(path.dirname(usersPath), "access-requests.enc") : undefined,
          secret: process.env.SWAPARANG_GATEWAY_SECRET
        })
      : undefined;
  const guests = !authOff && (opts?.guest ?? guestModeFromEnv(process.env)) ? new GuestStore(guestPricesFromEnv(process.env)) : undefined;
  if (guests) console.log(`[swaparang] Guest mode on: $${guests.prices.budgetUsd} per visitor without signing in (SWAPARANG_GUEST=0 to turn off)`);
  const turnstile = guests ? (opts?.turnstile === undefined ? turnstileFromEnv(process.env) : opts.turnstile ?? undefined) : undefined;
  const guestOf = (res: Response): GuestSession | undefined => res.locals.guest as GuestSession | undefined;
  /** The asker's own vault: a guest's sandbox, the account's workbench, or the only one when accounts are off */
  const stateOf = (res: Response): SwaparangState => guestOf(res)?.state ?? (authOff ? state : workbenchVault(userOf(res).id));
  const noSeeder: TextModelSeeder = () => Promise.resolve({ added: 0, failed: 0 });
  // a guest's own hidden words plus the local models (their text is kept out of the review queue)
  const guestSeeder = (g: GuestSession): TextModelSeeder => (g.seeder ??= promptSeederFromEnv(process.env, { textDetector: opts?.textDetector, rules: g.words ?? null }) ?? noSeeder);
  const wordsOf = (res: Response): UserRules | undefined => (guestOf(res) ? guestOf(res)!.words : userRules);
  const guardRulesOf = (res: Response): GuardRule[] => {
    const g = guestOf(res);
    return g ? [...g.guardRules, ...blockGuardRules(g.words)] : rulesFor(userOf(res).id);
  };
  const docPolicyOf = (res: Response) => guestOf(res)?.docPolicy ?? guardStore.getDocumentPolicy();
  // Guests can't run their own regular expressions: patterns execute on the shared server, and one that
  // backtracks badly would stall it for everyone. Keywords and plain hidden words are fine.
  const GUEST_NO_PATTERNS = "Patterns (/like this/) and regex rules need an account: they run on the shared server. Use keywords or plain words, or sign in.";
  const guardRulesHavePattern = (rules: GuardRule[]) => rules.some((r) => r.kind === "regex");
  const wordsHavePattern = (r: UserRules) => r.hide.some((h) => h.pattern) || r.block.some((b) => b.pattern);
  const guestCookie = (id: string, secure: boolean) => `${GUEST_COOKIE}=${id}; HttpOnly; SameSite=Lax; Path=/; Max-Age=86400${secure ? "; Secure" : ""}`;
  /** routes a guest may use; everything else under /api still needs an account */
  const GUEST_ROUTES: Array<[string, RegExp]> = [
    ["GET", /^\/(health|sample|guardrails|guardrails\/model-status|rules|vault|guest)$/],
    ["POST", /^\/(v[123]\/chat|ingest|decode|vault\/clear|guardrails\/test|guardrails\/documents\/test|guardrails\/reset|rules\/try|guest\/reset)$/],
    ["PUT", /^\/(guardrails|guardrails\/documents|rules)$/]
  ];
  const guestRoute = (method: string, p: string) => GUEST_ROUTES.some(([m, rx]) => m === method && rx.test(p));
  /** routes that cost something (blocked once the budget is used up) */
  const guestPaid = (method: string, p: string) => method === "POST" && !/^\/(vault\/clear|guardrails\/reset|guest\/reset)$/.test(p);

  // Prose files (.txt, .md, .log) become one row per line. Their lines are free text like a chat message,
  // so the local models read them too (the rules alone miss things like a street written in a sentence);
  // spreadsheet columns keep their column rules. Bounded so a long log doesn't stall the request.
  const PROSE_MODEL_LINES = 200;
  const seedHiddenWords = hiddenWordsTableSeeder(() => userRules);
  const seedProse = async (tables: SheetTable[], res: Response): Promise<SheetTable[]> => {
    const g = guestOf(res);
    const st = stateOf(res);
    const sd = g ? guestSeeder(g) : seeder;
    // Always-hide words and patterns apply to every cell, not only to the question
    if (g) await hiddenWordsTableSeeder(() => g.words)(tables, st);
    else await seedHiddenWords(tables, st);
    if (!sd) return tables;
    const lines = tables
      .filter((t) => t.headers.length === 2 && t.headers[0] === "LineNo" && t.headers[1] === "Notes")
      .flatMap((t) => t.rows.map((r) => String(r.Notes ?? "")))
      .filter((l) => /[\p{L}]{2,}/u.test(l))
      .slice(0, PROSE_MODEL_LINES);
    if (lines.length === 0) return tables;
    await runFor(userOf(res).id, () => sd(lines, st)); // throws only when the model is required: the file is refused, like a message
    return tables;
  };

  const resolveRequestTables = async (body: {
    datasetId?: string;
    tables?: SheetTable[];
    rawText?: string;
    secondaryRawText?: string;
    filename?: string;
  }, res: Response): Promise<SheetTable[]> => seedProse(await resolveTablesOnly(body, userOf(res).id), res);

  // Data guardrails for cloaked downloads and batch jobs: what leaves as a file goes to an AI just as
  // surely as a chat does. Redactions apply; a block refuses the file (422). Null when it answered.
  const guardDataOrRefuse = (res: Response, tables: SheetTable[]): SheetTable[] | null => {
    const pre = guardRequest("", tables, guardRulesOf(res));
    if (pre.report.blocked) {
      const rule = guardRulesOf(res).find((r) => r.name === pre.report.blockedBy);
      res.status(422).json({ error: `Blocked by guardrail "${pre.report.blockedBy}"${rule?.message ? `: ${rule.message}` : ""}`, guardrails: pre.report });
      return null;
    }
    return pre.tables;
  };

  const resolveTablesOnly = async (body: {
    datasetId?: string;
    tables?: SheetTable[];
    rawText?: string;
    secondaryRawText?: string;
    filename?: string;
  }, owner: string): Promise<SheetTable[]> => {
    if (body.tables && body.tables.length > 0) return body.tables;
    if (body.datasetId) {
      const ds = datasetStore.get(body.datasetId, owner);
      // gone, or someone else's: say so, never go on with other data (a preview, the sample)
      if (!ds) throw new UploadGoneError();
      if (ds.tables.length > 0) return ds.tables;
    }
    const tables = await ingestAnyInput(body.rawText || SAMPLE_CUSTOMERS_CSV, body.filename || "data.csv");
    if (body.secondaryRawText && body.secondaryRawText.trim()) {
      const extra = await ingestAnyInput(body.secondaryRawText, "orders.csv");
      tables.push(...extra);
    }
    return tables;
  };

  // This server holds the real<->fake vault and returns decoded (real) data, so it must not be
  // reachable from arbitrary websites. Only loopback hosts and explicitly allowed hosts/origins pass.
  const allowedHosts = new Set([
    "localhost",
    "127.0.0.1",
    "[::1]",
    ...parseList(opts?.allowedHosts ?? process.env.SWAPARANG_ALLOWED_HOSTS).map((h) => h.toLowerCase()),
    // In GitHub Codespaces: this codespace's own forwarded address, and only that one
    ...(codespacesHost() ? [codespacesHost()!] : [])
  ]);
  const allowedOrigins = parseList(opts?.allowedOrigins ?? process.env.SWAPARANG_ALLOWED_ORIGINS);

  app.use((req, res, next) => {
    // Host check blocks DNS-rebinding attacks (attacker domain resolving to 127.0.0.1)
    const hostHeader = (req.headers.host ?? "").toLowerCase();
    const hostname = hostHeader.startsWith("[") ? hostHeader.slice(0, hostHeader.indexOf("]") + 1) : hostHeader.split(":")[0];
    if (!allowedHosts.has(hostname)) {
      res.status(403).json({ error: `Host '${hostname}' not allowed. Add it to SWAPARANG_ALLOWED_HOSTS.` });
      return;
    }
    // Origin check blocks cross-site reads and CSRF from other websites open in the same browser
    const origin = req.headers.origin;
    if (origin && !allowedOrigins.includes(origin)) {
      let sameOrigin = false;
      try {
        sameOrigin = new URL(origin).host.toLowerCase() === hostHeader;
      } catch {
        sameOrigin = false;
      }
      if (!sameOrigin) {
        res.status(403).json({ error: `Origin '${origin}' not allowed. Add it to SWAPARANG_ALLOWED_ORIGINS.` });
        return;
      }
    }
    next();
  });
  if (allowedOrigins.length > 0) {
    app.use(cors({ origin: allowedOrigins }));
  }
  app.use(express.json({ limit: "100mb" }));
  // Pages load scripts and data only from this origin. Inline styles stay allowed (the UI sets
  // style attributes from templates); inline scripts, plugins and framing by other sites do not.
  app.use((_req, res, next) => {
    res.setHeader(
      "Content-Security-Policy",
      // Turnstile (guest check) loads its script and challenge frame from Cloudflare, only when configured
      `default-src 'self'; script-src 'self'${turnstile ? " https://challenges.cloudflare.com" : ""}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; ` +
        `connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'${turnstile ? "; frame-src https://challenges.cloudflare.com" : ""}`
    );
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
    next();
  });
  mountLegal(app, publicDir);
  // Public front page (SWAPARANG_LANDING=1): signed-out visitors at / read what Swaparang does and can ask for an
  // account. /signin is the way in; links into the app (an invite, /v1) skip the page.
  const appPage = (res: Response, file: string) => {
    // One address, two pages: no cache may keep either. And no date or ETag to revalidate with: a proxy
    // (Cloudflare) can drop the ETag, both files carry the same date, and the browser would be told its
    // copy of the other page is still good, so signing in would show the front page again.
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Vary", "Cookie");
    res.sendFile(path.join(publicDir, file), { lastModified: false, etag: false, cacheControl: false });
  };
  app.get("/", (req, res, next) => {
    if (!accessRequests || userStore.count() === 0 || req.query.invite !== undefined) return next();
    appPage(res, sessionUser(req) ? "index.html" : "landing.html");
  });
  app.get("/signin", (req, res) => {
    if (authOff || sessionUser(req)) return res.redirect(302, "/");
    appPage(res, "index.html");
  });
  app.get("/landing.html", (_req, res) => res.redirect(302, "/"));
  // liveness for uptime monitors: no details, no sign-in
  const startedAt = Date.now();
  app.get("/healthz", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, uptimeS: Math.round((Date.now() - startedAt) / 1000) });
  });
  app.use(express.static(publicDir));

  // OpenAI-compatible endpoint for any app: /v1/chat/completions, /v1/models (internal key auth)
  mountGateway(app, {
    store: gatewayStore,
    baseSalt: () => state.vault.salt,
    rulesFor,
    classify,
    ownerExists: (userId) => authOff || ownerActive(userId),
    vaultFor: ownerVault,
    textModel,
    ocr: ocrClient,
    documents,
    onCall: onGatewayCall,
    ownerAllowance: authOff ? undefined : ownerAllowance,
    ownerGate
  });

  // OAuth 2.1 for MCP connectors (Claude.ai / Desktop custom connectors, ChatGPT, ...): tokens are Swaparang keys
  mountOAuth(app, {
    store: gatewayStore,
    currentUser: (req) => (authOff ? LOCAL_ADMIN : sessionUser(req)),
    ssoProviders: ssoProviders.map((p) => ({ label: p.label, startPath: p.id === "oidc" ? "/api/auth/oidc/start" : `/api/auth/sso/${p.id}/start` })),
    publicUrl: publicUrl(),
    filePath: dataDir ? path.join(dataDir, "oauth.json") : undefined
  });

  // Remote MCP (Streamable HTTP) at /mcp with the same keys, metered per tool call; files at /v1/workspace/files
  const mcpHttp =
    opts?.mcpHttp === false
      ? undefined
      : mountMcpHttp(app, {
          store: gatewayStore,
          vaultFor: ownerVault,
          rulesFor,
          ownerExists: (userId) => authOff || ownerActive(userId),
          ownerAllowance: authOff ? undefined : ownerAllowance,
          ownerGate,
          workspaceDir: (owner) => path.join(workspaceRoot, safeOwner(owner)),
          schemaStoreFor,
          classifier: columnClassifier,
          textModel,
          tableSeeder: seedHiddenWords,
          auditFile: dataDir ? path.join(dataDir, "mcp-audit.jsonl") : undefined,
          version: "0.2.0",
          publicUrl: publicUrl(),
          workspaceQuota: Number(process.env.SWAPARANG_WORKSPACE_MAX_MB) > 0 ? Number(process.env.SWAPARANG_WORKSPACE_MAX_MB) * 1024 * 1024 : undefined
        });

  // Sign-in through an OpenID Connect provider (Keycloak, Auth0, Okta, Entra ID, Google...), next to
  // the local accounts. The remote MCP's OAuth sign-in page offers it too, so connectors and harness keys
  // belong to the same person.

  app.get("/api/auth/me", (req, res) => {
    const user = authOff ? LOCAL_ADMIN : sessionUser(req);
    const providers = ssoProviders.map((p) => ({ id: p.id, label: p.label, start: p.id === "oidc" ? "/api/auth/oidc/start" : `/api/auth/sso/${p.id}/start` }));
    // signed out with guest mode on: open (or find) this visitor's sandbox now, so the page's first
    // requests all share one sandbox instead of each starting their own
    let g = !user && guests && userStore.count() > 0 ? guests.get(readCookie(req.headers.cookie, GUEST_COOKIE)) : undefined;
    // with Turnstile on, the sandbox starts at POST /api/guest/start once the page has passed the check
    if (!user && guests && userStore.count() > 0 && !g && !turnstile) {
      g = guests.create(req.ip ?? "unknown");
      if (g) res.append("Set-Cookie", guestCookie(g.id, req.secure));
    }
    res.json({
      authEnabled: !authOff,
      needsSetup: !authOff && userStore.count() === 0,
      user: user ?? null,
      sso: providers[0] ? { label: providers[0].label } : null,
      providers,
      signup: signup.mode,
      // signed out, with guest mode on: the app opens as a guest (the sandbox starts on the first request)
      guest: g && guests ? { ...guests.usage(g), prices: guests.prices } : null,
      // signed out, no sandbox yet, Turnstile on: pass the check, then POST /api/guest/start
      guestStart: !user && !g && guests && turnstile && userStore.count() > 0 ? { turnstileSiteKey: turnstile.siteKey } : null
    });
  });

  // Start a guest sandbox after a Turnstile check (only used when Turnstile is configured)
  app.post("/api/guest/start", async (req, res) => {
    const user = authOff ? LOCAL_ADMIN : sessionUser(req);
    if (!guests || user || userStore.count() === 0) {
      res.status(404).json({ error: "Guest mode is not available." });
      return;
    }
    let g = guests.get(readCookie(req.headers.cookie, GUEST_COOKIE));
    if (!g) {
      const ip = req.ip ?? "unknown";
      if (turnstile) {
        const token = typeof (req.body as { token?: unknown })?.token === "string" ? (req.body as { token: string }).token : "";
        if (!(await verifyTurnstile(turnstile, token, ip))) {
          res.status(403).json({ error: "The human check didn't pass. Reload the page to try again, or sign in.", signIn: true });
          return;
        }
      }
      g = guests.create(ip);
      if (!g) {
        res.status(429).json({ error: "Too many guest sessions from this address today. Sign in to go on.", signIn: true });
        return;
      }
      res.append("Set-Cookie", guestCookie(g.id, req.secure));
    }
    res.json({ guest: { ...guests.usage(g), prices: guests.prices } });
  });

  if (ssoProviders.length) {
    const ssoPage = (status: number, res: Response, title: string, body: string, refreshTo?: string) => {
      const e = (v: string) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
      res.status(status).type("html").setHeader("Cache-Control", "no-store");
      res.send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer">${refreshTo ? `<meta http-equiv="refresh" content="0;url=${e(refreshTo)}">` : ""}<title>${e(title)}</title><style>body{font:15px system-ui,sans-serif;background:#0d1117;color:#e6edf3;display:grid;place-items:center;min-height:100vh;margin:0}div{max-width:420px;padding:24px;border:1px solid #30363d;border-radius:10px;background:#161b22}a{color:#58a6ff}</style></head><body><div><h1 style="font-size:18px">${e(title)}</h1><p>${e(body)}</p><p><a href="${e(refreshTo ?? "/")}">${refreshTo ? "Continue" : "Back to Swaparang"}</a></p></div></body></html>`);
    };
    const origin = (req: Request) => publicUrl() ?? `${req.protocol}://${req.headers.host}`;
    const start = (p: SsoProvider) => async (req: Request, res: Response) => {
      try {
        const redirectUri = p.redirectUri ?? `${origin(req)}${p.callbackPath}`;
        const { url, browser } = await p.start(redirectUri, String(req.query.return ?? "/"));
        const cookies = [oidcCookie(browser, req.secure)];
        // an invite link (?invite=...) lets a new account in when sign-up is invite-only
        if (typeof req.query.invite === "string" && signup.inviteCode && req.query.invite === signup.inviteCode) cookies.push(inviteCookie(inviteToken(signup.inviteCode), req.secure));
        res.setHeader("Set-Cookie", cookies);
        res.setHeader("Cache-Control", "no-store");
        res.redirect(302, url);
      } catch (err) {
        console.warn(`[swaparang] ${p.id} sign-in start failed: ${(err as Error).message}`);
        ssoPage(502, res, "Sign-in is unavailable", "Swaparang could not reach the sign-in provider. Try again, or sign in with a Swaparang password.");
      }
    };
    const finish = (p: SsoProvider) => async (req: Request, res: Response) => {
      const clear = [clearedOidcCookie(), clearedInviteCookie()];
      try {
        const { identity, returnTo, access } = await p.finish(req.query as Record<string, unknown>, readCookie(req.headers.cookie, OIDC_COOKIE));
        if (access && !access.allowed) {
          res.setHeader("Set-Cookie", clear);
          return ssoPage(403, res, "Not allowed", access.reason ?? "This account may not sign in.");
        }
        const existing = !!userStore.findByOidc(identity.iss, identity.sub);
        const decision = decideSignIn(identity, signup, { existing, invited: inviteMatches(readCookie(req.headers.cookie, INVITE_COOKIE), signup) });
        if (!decision.allowed) {
          res.setHeader("Set-Cookie", clear);
          return ssoPage(403, res, "Not allowed", decision.reason);
        }
        const user = userStore.upsertOidc({
          iss: identity.iss,
          sub: identity.sub,
          username: identity.username,
          email: identity.email,
          admin: decision.admin || !!access?.admin,
          provider: p.id,
          // the demo allowance is for people, not for the service's own admins
          monthlyLimit: decision.admin || access?.admin ? undefined : signup.monthlyLimit || undefined
        });
        res.setHeader("Set-Cookie", [sessionCookie(sessions.create(user.id), req.secure), ...clear]);
        // A page, not a 302: the session cookie is SameSite=Strict, so the browser sends it only on a
        // navigation started from this site, not on the tail of the provider's cross-site redirect
        ssoPage(200, res, "Signed in", `Signed in as ${user.username}.`, returnTo);
      } catch (err) {
        res.setHeader("Set-Cookie", clear);
        ssoPage(400, res, "Sign-in failed", (err as Error).message);
      }
    };
    for (const p of ssoProviders) {
      // the generic OIDC provider keeps its original paths (already registered at the provider)
      const base = p.id === "oidc" ? "/api/auth/oidc" : `/api/auth/sso/${p.id}`;
      app.get(`${base}/start`, start(p));
      app.get(p.callbackPath, finish(p));
    }
  }

  // First run only: the first account is the admin
  app.post("/api/auth/setup", (req, res) => {
    if (authOff || userStore.count() > 0) {
      res.status(409).json({ error: "Setup is already complete. Sign in instead." });
      return;
    }
    try {
      const body = req.body as { username?: unknown; password?: unknown };
      const user = userStore.create({ username: body.username, password: body.password, role: "admin" });
      startSession(req, res, user.id);
      res.json({ user: { id: user.id, username: user.username, role: user.role } });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // Checking a password is slow on purpose, and the lock below counts per name: this also limits one client trying many names
  const loginLimiter = rateLimit({ windowMs: 60_000, limit: 60, message: { error: "Too many sign-in attempts. Wait a minute and try again." } });
  app.post("/api/auth/login", loginLimiter, (req, res) => {
    const body = req.body as { username?: unknown; password?: unknown; code?: unknown };
    const username = typeof body.username === "string" ? body.username.trim().slice(0, 64) : "";
    const password = typeof body.password === "string" ? body.password.slice(0, 200) : "";
    const wait = throttle.lockedFor(username);
    if (wait > 0) {
      res.status(429).json({ error: `Too many failed attempts. Try again in ${wait} s.` });
      return;
    }
    const found = username && password ? userStore.authenticate(username, password) : undefined;
    if (found?.disabled) {
      res.status(403).json({ error: "This account is turned off. Ask the service's owner." });
      return;
    }
    const user = found;
    if (!user) {
      throttle.fail(username);
      res.status(401).json({ error: "Wrong username or password." });
      return;
    }
    throttle.succeed(username);
    if (user.twoStep) {
      if (typeof body.code !== "string" || !body.code.trim()) {
        res.status(401).json({ needsCode: true, error: "Enter the code from your authenticator app." });
        return;
      }
      const wrong = secondStepError(user.id, body.code);
      if (wrong) {
        res.status(wrong.status).json({ needsCode: true, error: wrong.error });
        return;
      }
    }
    startSession(req, res, user.id);
    res.json({ user: { id: user.id, username: user.username, role: user.role, ...(user.mustChangePassword ? { mustChangePassword: true } : {}) } });
  });

  // Anyone may ask for an account when the front page is on. The answer never says whether an address is
  // already known. The plain-form branch serves visitors without JavaScript.
  app.post("/api/access-requests", express.urlencoded({ extended: false, limit: "16kb" }), (req, res) => {
    if (!accessRequests) {
      res.status(404).json({ error: "This server doesn't take requests for access." });
      return;
    }
    const body = (req.body ?? {}) as { email?: unknown; note?: unknown; website?: unknown };
    // "website" is a field people never see; only a form-filling bot answers it
    const result = body.website ? "ok" : accessRequests.add(body, req.ip ?? "unknown");
    const plainForm = !!req.is("application/x-www-form-urlencoded");
    if (result === "ok") {
      if (plainForm) res.redirect(303, "/#asked");
      else res.json({ ok: true });
      return;
    }
    const [status, error] = {
      "bad-email": [400, "That doesn't look like an email address. Check it and try again."],
      "too-many": [429, "That's several requests from your network today. Try again tomorrow."],
      full: [503, "The waiting list is full right now. Try again in a few days."]
    }[result] as [number, string];
    if (plainForm) res.status(status).type("text").send(error);
    else res.status(status).json({ error });
  });

  app.post("/api/auth/logout", (req, res) => {
    sessions.revoke(readCookie(req.headers.cookie, SESSION_COOKIE));
    res.setHeader("Set-Cookie", clearedSessionCookie());
    res.json({ ok: true });
  });

  // Everything else under /api needs a signed-in user
  app.use("/api", (req, res, next) => {
    const user = authOff ? LOCAL_ADMIN : sessionUser(req);
    if (!user && guests && userStore.count() > 0 && guestRoute(req.method, req.path)) {
      let g = guests.get(readCookie(req.headers.cookie, GUEST_COOKIE));
      if (!g && turnstile) {
        res.status(401).json({ error: "Reload the page to start a guest session, or sign in.", signIn: true, guestStart: true });
        return;
      }
      if (!g) {
        g = guests.create(req.ip ?? "unknown");
        if (!g) {
          res.status(429).json({ error: "Too many guest sessions from this address today. Sign in to go on.", signIn: true });
          return;
        }
        res.append("Set-Cookie", guestCookie(g.id, req.secure));
      }
      if (guestPaid(req.method, req.path) && guests.left(g) <= 0) {
        res.status(402).json({ error: `You've used the $${guests.prices.budgetUsd} guest budget. Sign in to keep going.`, signIn: true, guest: guests.usage(g) });
        return;
      }
      res.locals.guest = g;
      res.locals.user = { id: `guest:${g.id}`, username: "guest", role: "guest" } as unknown as SessionUser;
      next();
      return;
    }
    if (!user) {
      res.status(401).json({ error: "Sign in required.", ...(guests ? { signIn: true } : {}) });
      return;
    }
    if (user.mustChangePassword && !(req.method === "POST" && req.path === "/auth/password")) {
      res.status(403).json({ error: "Choose your own password first.", mustChangePassword: true });
      return;
    }
    res.locals.user = user;
    next();
  });

  // A guest's budget and sandbox
  app.get("/api/guest", (_req, res) => {
    const g = guestOf(res);
    if (!g || !guests) {
      res.status(404).json({ error: "Not a guest." });
      return;
    }
    res.json({ ...guests.usage(g), prices: guests.prices, vaultSize: g.state.vault.size() });
  });
  app.post("/api/guest/reset", (_req, res) => {
    const g = guestOf(res);
    if (!g || !guests) {
      res.status(404).json({ error: "Not a guest." });
      return;
    }
    guests.reset(g);
    res.json({ ok: true, ...guests.usage(g) });
  });
  const guestCharge = (res: Response, usd: number) => {
    const g = guestOf(res);
    if (g && guests) guests.charge(g, usd);
  };
  const guestUsageOf = (res: Response) => {
    const g = guestOf(res);
    return g && guests ? { guest: guests.usage(g) } : {};
  };

  app.post("/api/auth/password", (req, res) => {
    const me = userOf(res);
    const body = req.body as { current?: unknown; next?: unknown };
    const stored = userStore.get(me.id);
    // replacing a temporary password: they signed in with it just now, so it isn't asked for again
    if (!stored || (!me.mustChangePassword && (typeof body.current !== "string" || !userStore.authenticate(stored.username, body.current)))) {
      res.status(400).json({ error: "Current password is wrong." });
      return;
    }
    try {
      userStore.setPassword(me.id, body.next);
      sessions.revokeUser(me.id, readCookie(req.headers.cookie, SESSION_COOKIE));
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // Second step at sign-in, for one's own account. Every change asks for the password again, and once it is
  // on also for a code, so a borrowed browser session can't turn it on, off or read new recovery codes.
  const pendingTwoStep = new Map<string, { secret: string; expires: number }>();
  const ownAccount = (res: Response, body: { password?: unknown; code?: unknown }) => {
    const u = userStore.get(userOf(res).id);
    const no = (status: number, error: string) => void res.status(status).json({ error });
    if (!u || u.oidc || !u.passwordHash) return no(400, "This account signs in through a provider. Turn on its second step there.");
    const wait = throttle.lockedFor(u.username);
    if (wait > 0) return no(429, `Too many failed attempts. Try again in ${wait} s.`);
    if (typeof body.password !== "string" || !userStore.authenticate(u.username, body.password.slice(0, 200))) {
      throttle.fail(u.username);
      return no(400, "Password is wrong.");
    }
    throttle.succeed(u.username);
    if (u.twoStep) {
      const wrong = secondStepError(u.id, body.code);
      // not 401: the page takes that for an ended session
      if (wrong) return no(wrong.status === 401 ? 400 : wrong.status, wrong.error);
    }
    return u;
  };
  app.post("/api/auth/two-step/start", (req, res) => {
    const u = ownAccount(res, req.body ?? {});
    if (!u) return;
    const secret = newSecret();
    pendingTwoStep.set(u.id, { secret, expires: Date.now() + 10 * 60_000 });
    res.setHeader("cache-control", "no-store");
    res.json({ secret, qr: qrPath(setupUri(u.username, secret)) });
  });
  app.post("/api/auth/two-step/confirm", (req, res) => {
    const me = userOf(res);
    const p = pendingTwoStep.get(me.id);
    if (!p || p.expires < Date.now()) {
      pendingTwoStep.delete(me.id);
      res.status(400).json({ error: "That took more than 10 minutes. Start again.", restart: true });
      return;
    }
    const code = sixDigits(req.body?.code);
    const step = code && matchCode(p.secret, code);
    if (!step) {
      res.status(400).json({ error: "That code doesn't match. Check that your phone's clock is set automatically, then try the next code." });
      return;
    }
    pendingTwoStep.delete(me.id);
    const recovery = newRecoveryCodes();
    userStore.setTwoStep(me.id, { secretEnc: gatewayStore.encrypt(p.secret), lastStep: step, recovery: recovery.map((c) => hashRecovery(c)!) });
    sessions.revokeUser(me.id, readCookie(req.headers.cookie, SESSION_COOKIE));
    res.setHeader("cache-control", "no-store");
    res.json({ ok: true, recovery });
  });
  app.post("/api/auth/two-step/recovery", (req, res) => {
    const u = ownAccount(res, req.body ?? {});
    if (!u) return;
    if (!u.twoStep) {
      res.status(400).json({ error: "The second step is off." });
      return;
    }
    const recovery = newRecoveryCodes();
    userStore.setTwoStep(u.id, { ...u.twoStep, recovery: recovery.map((c) => hashRecovery(c)!) });
    res.setHeader("cache-control", "no-store");
    res.json({ ok: true, recovery });
  });
  app.post("/api/auth/two-step/off", (req, res) => {
    const u = ownAccount(res, req.body ?? {});
    if (!u) return;
    userStore.setTwoStep(u.id, undefined);
    res.json({ ok: true });
  });
  // someone else lost their phone and their recovery codes
  app.post("/api/users/:id/two-step/off", requireAdmin, (req, res) => {
    const id = String(req.params.id);
    if (id === userOf(res).id) {
      res.status(400).json({ error: "Turn off your own second step under your account, with your password and a code." });
      return;
    }
    try {
      userStore.setTwoStep(id, undefined);
      sessions.revokeUser(id);
      res.json({ ok: true });
    } catch (err) {
      res.status(404).json({ error: (err as Error).message });
    }
  });

  app.get("/api/users", requireAdmin, (_req, res) => {
    // with this month's usage across each person's keys (calls, values hidden)
    const users = userStore.list().map((u) => {
      const use = gatewayStore.ownerUsage(u.id);
      return { ...u, usage: { calls: use.chat + use.mcp, chat: use.chat, mcp: use.mcp, values: use.values } };
    });
    res.json({ users, persisted: userStore.persisted, signup: signup.mode, defaultMonthlyLimit: signup.monthlyLimit });
  });
  // a person's monthly call limit across their keys (0 = none), and turning their access off or on
  app.put("/api/users/:id/limit", requireAdmin, (req, res) => {
    try {
      const u = userStore.setMonthlyLimit(String(req.params.id), req.body?.monthlyLimit);
      res.json({ ok: true, monthlyLimit: u.monthlyLimit ?? 0 });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });
  app.put("/api/users/:id/disabled", requireAdmin, (req, res) => {
    const id = String(req.params.id);
    if (id === userOf(res)?.id) {
      res.status(400).json({ error: "You can't turn off your own account." });
      return;
    }
    try {
      const u = userStore.setDisabled(id, req.body?.disabled === true);
      if (u.disabled) sessions.revokeUser(u.id);
      res.json({ ok: true, disabled: !!u.disabled });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });
  // anyone signed in: their own usage this month, their allowance and their keys' usage
  app.get("/api/me/usage", (_req, res) => {
    const me = userOf(res);
    if (!me) {
      res.status(401).json({ error: "Sign in first." });
      return;
    }
    const use = gatewayStore.ownerUsage(me.id);
    const limit = authOff ? 0 : (userStore.get(me.id)?.monthlyLimit ?? 0);
    const now = new Date();
    const resets = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
    res.json({
      month: now.toISOString().slice(0, 7),
      calls: use.chat + use.mcp,
      chat: use.chat,
      mcp: use.mcp,
      valuesHidden: use.values,
      limit,
      left: limit ? Math.max(0, limit - use.chat - use.mcp) : null,
      resets,
      inProgress: ownerGate ? ownerGate.load(me.id) : null
    });
  });

  app.post("/api/users", requireAdmin, (req, res) => {
    try {
      const body = req.body as { username?: unknown; password?: unknown; role?: unknown };
      res.json({ user: userStore.create(body, { temporary: true }) });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // Requests for access from the front page: read by admins, deleted once answered
  app.get("/api/access-requests", requireAdmin, (_req, res) => {
    res.json({ enabled: !!accessRequests, requests: accessRequests?.list() ?? [] });
  });
  app.delete("/api/access-requests/:id", requireAdmin, (req, res) => {
    if (!accessRequests?.remove(String(req.params.id))) {
      res.status(404).json({ error: "That request is gone already." });
      return;
    }
    res.json({ ok: true });
  });

  // Reset one account's gateway / MCP vault (e.g. after a wrong column verdict taught it to swap an ordinary
  // word). Its earlier fakes no longer decode afterwards; the account's keys, files and settings are kept.
  app.post("/api/users/:id/vault/reset", requireAdmin, (req, res) => {
    const id = String(req.params.id);
    if (!authOff && !userStore.get(id)) {
      res.status(404).json({ error: "User not found." });
      return;
    }
    ownerVaults.delete(id);
    if (dataDir) fs.rmSync(path.join(dataDir, "owners", safeOwner(id), "vault.enc"), { force: true });
    res.json({ ok: true });
  });

  app.delete("/api/users/:id", requireAdmin, (req, res) => {
    const id = String(req.params.id);
    if (id === userOf(res).id) {
      res.status(400).json({ error: "You can't delete your own account." });
      return;
    }
    try {
      userStore.delete(id);
      sessions.revokeUser(id);
      guardStore.deleteUserRules(id);
      gatewayStore.deleteUser(id);
      // Right to erasure: the user's vault, saved column decisions and workspace files go too
      ownerVaults.delete(id);
      workbenchVaults.delete(id);
      datasetStore.deleteOwner(id);
      batchManager.deleteOwner(id);
      ownerSchemas.delete(id);
      for (const dir of [dataDir ? path.join(dataDir, "owners", safeOwner(id)) : undefined, path.join(workspaceRoot, safeOwner(id))]) {
        if (dir) fs.rmSync(dir, { recursive: true, force: true });
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post("/api/users/:id/password", requireAdmin, (req, res) => {
    const id = String(req.params.id);
    try {
      userStore.setPassword(id, (req.body as { password?: unknown }).password, { temporary: id !== userOf(res).id });
      sessions.revokeUser(id);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // ---------- gateway management (signed-in users) ----------
  app.get("/api/gateway", (req, res) => {
    const me = userOf(res);
    const host = req.headers.host ?? "localhost:8787";
    res.json({
      baseUrl: `${publicUrl() ?? `${req.protocol}://${host}`}/v1`,
      persisted: gatewayStore.persisted,
      connections: gatewayStore.listConnections(me),
      keys: gatewayStore.listKeys(me)
    });
  });

  // What went through the gateway: your own calls (admins: everyone's, plus requests with no valid key)
  app.get("/api/gateway/traffic", (req, res) => {
    const me = userOf(res);
    const all = me.role === "admin" && req.query.all !== "0";
    const calls = traffic.list({ owner: all ? undefined : me.id, limit: Math.min(500, Number(req.query.limit) || 200) });
    const lf = getLangfuseEnvStatus();
    const ls = getLangSmithEnvStatus();
    res.json({
      scope: all ? "everyone" : "mine",
      summary: summarize(calls),
      calls,
      tracing: { langfuse: lf.enabled && lf.hasEnvKeys ? lf.baseUrl : null, langsmith: ls.enabled && ls.hasEnvKey ? ls.project : null }
    });
  });

  // KPI row and trend for the dashboard: same scope as /api/gateway/traffic. Counts only, no text.
  app.get("/api/gateway/overview", (req, res) => {
    const me = userOf(res);
    const all = me.role === "admin" && req.query.all !== "0";
    const keys = gatewayStore.listKeys(me).filter((k) => all || k.owner === me.id);
    res.json({
      scope: all ? "everyone" : "mine",
      ...overview(traffic, {
        owner: all ? undefined : me.id,
        keys,
        tzOffsetMin: Number(req.query.tz) || 0,
        days: Number(req.query.days) || 14,
        ownerName: (id) => (id === me.id ? me.username : userStore.get(id)?.username ?? "(removed user)")
      })
    });
  });

  app.post("/api/gateway/traffic/clear", (_req, res) => {
    const me = userOf(res);
    traffic.clear(me.role === "admin" ? undefined : me.id);
    res.json({ ok: true });
  });

  app.post("/api/gateway/connections", (req, res) => {
    try {
      res.json({ connection: gatewayStore.addConnection(userOf(res), (req.body ?? {}) as Record<string, unknown>) });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.delete("/api/gateway/connections/:id", (req, res) => {
    try {
      gatewayStore.deleteConnection(userOf(res), String(req.params.id));
      res.json({ ok: true });
    } catch (err) {
      res.status(404).json({ error: (err as Error).message });
    }
  });

  app.post("/api/gateway/keys", (req, res) => {
    try {
      const { key, secret } = gatewayStore.createKey(userOf(res), (req.body ?? {}) as Record<string, unknown>);
      res.setHeader("cache-control", "no-store");
      res.json({ key, secret });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.patch("/api/gateway/keys/:id", (req, res) => {
    try {
      res.json({ key: gatewayStore.setQuota(userOf(res), String(req.params.id), (req.body ?? {}).monthlyQuota) });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.delete("/api/gateway/keys/:id", (req, res) => {
    try {
      gatewayStore.revokeKey(userOf(res), String(req.params.id));
      res.json({ ok: true });
    } catch (err) {
      res.status(404).json({ error: (err as Error).message });
    }
  });

  // AGPL-3.0 section 13: users interacting over the network are offered the corresponding source.
  // Set SWAPARANG_SOURCE_URL to the public repository of the version you run (with your changes, if any).
  app.get("/source", (_req, res) => {
    // unmodified Swaparang: the upstream repository; set SWAPARANG_SOURCE_URL when you run a modified version
    const url = process.env.SWAPARANG_SOURCE_URL || "https://github.com/arpanguria68-ui/swaparang";
    if (url && /^https:\/\//.test(url)) res.redirect(302, url);
    else res.type("text/plain").send("Swaparang is licensed under the GNU AGPL-3.0. The operator of this server must offer its source code; ask them for it, or see SWAPARANG_SOURCE_URL.");
  });
  app.get("/LICENSE", (_req, res) => res.sendFile(path.join(publicDir, "..", "LICENSE")));

  app.get("/api/health", async (_req, res) => {
    const lm = await checkLmStudioHealth();
    const st = stateOf(res);
    res.json({
      ok: true,
      vaultSize: st.vault.size(),
      vaultEpoch: st.vault.epoch,
      promptCacheSize: st.promptCache.size(),
      answerCacheSize: st.answerCache.size(),
      lmStudio: { ...lm, playgroundModel: lm.reachable ? pickPlaygroundModel(lm.models) : null },
      mockAllowed: mockAllowed(),
      langsmith: getLangSmithEnvStatus(),
      langfuse: getLangfuseEnvStatus()
    });
  });

  app.get("/api/sample", (_req, res) => {
    res.json({
      customersCsv: SAMPLE_CUSTOMERS_CSV,
      ordersCsv: SAMPLE_ORDERS_CSV
    });
  });

  app.post("/api/ingest", upload.single("file"), async (req, res) => {
    try {
      let tables: SheetTable[] = [];
      let filename = "pasted.csv";
      if (req.file) {
        filename = req.file.originalname;
        tables = await ingestAnyInput(req.file.buffer, req.file.originalname);
      } else if (typeof req.body?.rawText === "string") {
        filename = req.body.filename || "pasted.csv";
        tables = await ingestAnyInput(req.body.rawText, filename);
      } else {
        res.status(400).json({ error: "Provide a file upload or rawText body" });
        return;
      }

      const stored = datasetStore.put(tables, filename, userOf(res).id);
      guestCharge(res, guests?.prices.uploadUsd ?? 0);
      guestOf(res)?.datasets.add(stored.id);
      const summary = tables.map((t) => ({
        sheetName: t.sheetName,
        headers: t.headers,
        rowCount: t.rows.length
      }));
      const previewTables = tables.map((t) => ({
        sheetName: t.sheetName,
        headers: t.headers,
        rows: t.rows.slice(0, 200)
      }));

      res.json({
        datasetId: stored.id,
        totalRows: stored.totalRows,
        summary,
        previewTables,
        tables: stored.totalRows <= 2000 ? tables : undefined,
        ...guestUsageOf(res)
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/cloak", async (req, res) => {
    try {
      const { datasetId, rawText, filename, tables: suppliedTables, enableHybridSemantic, exportFormat, batchSize } = req.body as {
        datasetId?: string;
        rawText?: string;
        filename?: string;
        tables?: SheetTable[];
        enableHybridSemantic?: boolean;
        exportFormat?: "json" | "csv" | "xlsx" | "payload";
        batchSize?: number;
      };

      const tables = guardDataOrRefuse(res, await resolveRequestTables({ datasetId, tables: suppliedTables, rawText, filename }, res));
      if (!tables) return;

      const st = stateOf(res);
      const engine = new SwaparangEngine(st);
      const results = [];
      for (const t of tables) {
        results.push(await engine.cloakTable(t, { enableHybridSemantic: Boolean(enableHybridSemantic), chunkSize: batchSize }));
      }

      if (exportFormat === "payload") {
        const outPayload =
          results.length === 1
            ? results[0].payload
            : {
                version: 1,
                multiSheet: true,
                vaultEpoch: st.vault.epoch,
                sheets: results.map((r) => ({ sheetName: r.sheetName, payload: r.payload }))
              };
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.setHeader("content-disposition", 'attachment; filename="cloaked-payload.json"');
        res.send(JSON.stringify(outPayload, null, 2));
        return;
      }

      if (exportFormat === "csv" && results[0]) {
        const csv = serializeToCsv(
          results[0].columns.map((c) => c.name),
          results[0].cloakedRows
        );
        res.setHeader("content-type", "text/csv; charset=utf-8");
        res.setHeader("content-disposition", 'attachment; filename="cloaked-output.csv"');
        res.send(csv);
        return;
      }

      if (exportFormat === "xlsx") {
        const buf = await writeXlsxBuffer(
          results.map((r) => ({
            sheetName: `${r.sheetName}_Cloaked`,
            headers: r.columns.map((c) => c.name),
            rows: r.cloakedRows
          }))
        );
        res.setHeader("content-type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
        res.setHeader("content-disposition", 'attachment; filename="cloaked-output.xlsx"');
        res.send(buf);
        return;
      }

      res.json({
        results,
        auditJson: st.audit.toJson(st.vault),
        vaultSize: st.vault.size(),
        vaultEpoch: st.vault.epoch
      });
    } catch (err) {
      res.status(failStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  const handleVariant = async (variant: VariantId, req: express.Request, res: express.Response) => {
    try {
      const {
        query,
        datasetId,
        rawText,
        secondaryRawText,
        filename,
        tables: suppliedTables,
        provider,
        langsmith,
        langfuse,
        topK
      } = req.body as {
        query: string;
        datasetId?: string;
        rawText?: string;
        secondaryRawText?: string;
        filename?: string;
        tables?: SheetTable[];
        provider?: ProviderConfig;
        langsmith?: LangSmithConfig;
        langfuse?: LangfuseConfig;
        topK?: number;
      };

      if (typeof query !== "string" || !query.trim()) {
        res.status(400).json({ error: "query is required" });
        return;
      }
      const tooMuch = tooMuchText(query.length);
      if (tooMuch) {
        res.status(413).json({ error: tooMuch });
        return;
      }
      const providerError = providerConfigError(provider);
      if (providerError) {
        res.status(400).json({ error: providerError });
        return;
      }
      const g = guestOf(res);
      const st = stateOf(res);
      // A guest uses the server's local model, or their own service with their own key (never the server's)
      let guestService: string | undefined;
      if (g) {
        if (!provider || provider.provider === "mock") {
          res.status(400).json({ error: "Pick a model: the server's local model, or your own AI service." });
          return;
        }
        if (provider.provider === "lmstudio") {
          provider.baseUrl = undefined; // always the server's own local model server
          provider.apiKey = undefined;
        } else {
          if (!provider.apiKey?.trim()) {
            res.status(400).json({ error: "Your own AI service needs your API key." });
            return;
          }
          const why = guestEndpointError(provider.baseUrl);
          if (why) {
            res.status(400).json({ error: why });
            return;
          }
          guestService = provider.baseUrl?.trim() || (provider.provider === "anthropic" ? "https://api.anthropic.com" : "https://api.openai.com/v1");
          provider.baseUrl = guestService;
        }
        provider.embeddingBaseUrl = undefined;
        if (datasetId && !g.datasets.has(datasetId)) {
          res.status(404).json({ error: "That dataset isn't one you uploaded. Upload it again." });
          return;
        }
      }

      const tables = await resolveRequestTables({
        datasetId,
        tables: suppliedTables,
        rawText,
        secondaryRawText,
        filename: filename || "customers.csv"
      }, res);

      // Guardrails pre-flight: query + every data cell, before anything is cloaked or sent
      const rules = guardRulesOf(res);
      // Pattern rules first; the local-model pass only runs when they didn't already block
      const pre = await applyModelGuards(guardRequest(query, tables, rules), rules, { classify });
      if (pre.report.blocked) {
        metricsStore.recordBlocked(variant, pre.report, userOf(res).id);
        const rule = rules.find((r) => r.name === pre.report.blockedBy);
        res.status(422).json({
          error: `Blocked by guardrail "${pre.report.blockedBy}"${rule?.message ? `: ${rule.message}` : ""}`,
          guardrails: pre.report
        });
        return;
      }

      if (!provider && !mockAllowed()) {
        res.status(400).json({ error: "provider is required: the mock model is turned off on this server" });
        return;
      }
      const providerCfg: ProviderConfig = provider ?? {
        provider: "mock",
        model: "swaparang-echo-sim-v1"
      };

      // Local text / decision model on the question (the table goes through the column rules)
      if (textModel) {
        try {
          await runFor(userOf(res).id, () => (g ? guestSeeder(g) : textModel)([pre.query], st));
        } catch (e) {
          res.status(503).json({ error: (e as Error).message });
          return;
        }
      }

      const run = () =>
        variant === "v1"
          ? runVariant1(pre.tables, pre.query, providerCfg, st, { topK })
          : variant === "v2"
          ? runVariant2(pre.tables, pre.query, providerCfg, st, { topK })
          : runVariant3(pre.tables, pre.query, providerCfg, st, { topK });
      const trace = g ? await runWithGuestService([guestService], run) : await run();

      // Guardrails post-flight on what the user will see
      const post = guardResponse(trace.restoredResponse, rules);
      trace.restoredResponse = post.text;
      trace.guardrails = mergeReports(pre.report, post.report);

      // Value-free evaluation metrics (egress leak check, restore/citation fidelity, latency...)
      if (g) {
        // a guest's runs stay out of the shared evaluation metrics and the operator's tracing
        guestCharge(res, guests!.chatCost(providerCfg.provider === "lmstudio", trace.tokenUsage, JSON.stringify(trace.outboundPayload ?? "").length, trace.restoredResponse.length));
        res.json({ trace, vaultSize: st.vault.size(), vaultEpoch: st.vault.epoch, ...guestUsageOf(res) });
        return;
      }
      trace.metrics = metricsStore.record(trace, pre.tables, st, userOf(res).id);

      const traceMeta = {
        vaultEpoch: st.vault.epoch,
        vaultSize: st.vault.size(),
        sheetCount: tables.length,
        rowCount: tables.reduce((s, t) => s + t.rows.length, 0)
      };

      const [lsReport, lfReport] = await Promise.all([
        tracePipelineWithLangSmith(trace, { ...traceMeta, cfg: langsmith }),
        tracePipelineWithLangfuse(trace, { ...traceMeta, cfg: langfuse })
      ]);
      trace.langsmith = lsReport;
      trace.langfuse = lfReport;

      res.json({
        trace,
        vaultSize: st.vault.size(),
        vaultEpoch: st.vault.epoch
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Message only (no request body): enough to see failures in `docker logs` without logging data
      console.error(`[${variant}/chat] failed: ${message.slice(0, 300).replace(/[\r\n]+/g, " ")}`);
      res.status(failStatus(err)).json({ error: message });
    }
  };

  app.post("/api/v1/chat", (req, res) => handleVariant("v1", req, res));
  app.post("/api/v2/chat", (req, res) => handleVariant("v2", req, res));
  app.post("/api/v3/chat", (req, res) => handleVariant("v3", req, res));

  app.post("/api/decode", async (req, res) => {
    try {
      const { token, text, payload, payloads, allowHybridFuzzy, exportFormat } = req.body as {
        token?: string;
        text?: string;
        payload?: Parameters<typeof decodePayload>[0];
        payloads?: Array<{ sheetName?: string; payload: Parameters<typeof decodePayload>[0] }>;
        allowHybridFuzzy?: boolean;
        exportFormat?: "json" | "csv" | "xlsx";
      };
      // A payload file is { columns: [{ name }...], rows: [...] }; anything else is the caller's mistake, not a crash
      const payloadShapeError = (p: unknown, where: string): string | null => {
        const o = p as { columns?: unknown; rows?: unknown } | null;
        if (!o || typeof o !== "object" || Array.isArray(o)) return `${where} must be a Swaparang payload object (the "Encoded Payload (.json)" download).`;
        if (!Array.isArray(o.columns) || !o.columns.every((c) => c && typeof (c as { name?: unknown }).name === "string")) {
          return `${where}.columns must be a list of { name } entries.`;
        }
        if (!Array.isArray(o.rows)) return `${where}.rows must be a list.`;
        return null;
      };
      if (payloads !== undefined && !Array.isArray(payloads)) {
        res.status(400).json({ ok: false, error: "payloads must be a list of { sheetName, payload } entries." });
        return;
      }
      if (payloads && payloads.length > 0) {
        for (const [i, entry] of payloads.entries()) {
          const err = payloadShapeError((entry as { payload?: unknown } | null)?.payload, `payloads[${i}].payload`);
          if (err) {
            res.status(400).json({ ok: false, error: err });
            return;
          }
        }
        const decodedSheets = payloads.map((entry, idx) => ({
          sheetName: entry.sheetName || `Sheet${idx + 1}`,
          decoded: decodePayload(entry.payload, stateOf(res), { allowHybridFuzzy: Boolean(allowHybridFuzzy) }),
          headers: entry.payload.columns.map((c) => c.name)
        }));
        const failed = decodedSheets.find((s) => !s.decoded.ok);
        if (failed) {
          res.status(400).json({ ok: false, error: failed.decoded.error || "Payload decode failed" });
          return;
        }
        if (exportFormat === "csv" && decodedSheets[0]) {
          const csv = serializeToCsv(decodedSheets[0].headers, decodedSheets[0].decoded.rows);
          res.setHeader("content-type", "text/csv; charset=utf-8");
          res.setHeader("content-disposition", 'attachment; filename="decoded-output.csv"');
          res.send(csv);
          return;
        }
        if (exportFormat === "xlsx") {
          const buf = await writeXlsxBuffer(
            decodedSheets.map((s) => ({
              sheetName: `${s.sheetName}_Decoded`,
              headers: s.headers,
              rows: s.decoded.rows
            }))
          );
          res.setHeader("content-type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
          res.setHeader("content-disposition", 'attachment; filename="decoded-output.xlsx"');
          res.send(buf);
          return;
        }
        res.json({ ok: true, sheets: decodedSheets });
        return;
      }
      if (payload) {
        const shapeErr = payloadShapeError(payload, "payload");
        if (shapeErr) {
          res.status(400).json({ ok: false, error: shapeErr });
          return;
        }
        const decoded = decodePayload(payload, stateOf(res), { allowHybridFuzzy: Boolean(allowHybridFuzzy) });
        if (!decoded.ok) {
          res.status(400).json(decoded);
          return;
        }
        const headers = payload.columns.map((c) => c.name);
        if (exportFormat === "csv") {
          const csv = serializeToCsv(headers, decoded.rows);
          res.setHeader("content-type", "text/csv; charset=utf-8");
          res.setHeader("content-disposition", 'attachment; filename="decoded-output.csv"');
          res.send(csv);
          return;
        }
        if (exportFormat === "xlsx") {
          const buf = await writeXlsxBuffer([{ sheetName: "Decoded", headers, rows: decoded.rows }]);
          res.setHeader("content-type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
          res.setHeader("content-disposition", 'attachment; filename="decoded-output.xlsx"');
          res.send(buf);
          return;
        }
        res.json(decoded);
        return;
      }
      if ((text !== undefined && typeof text !== "string") || (token !== undefined && typeof token !== "string")) {
        res.status(400).json({ ok: false, error: "text and token must be strings." });
        return;
      }
      if (text !== undefined) {
        res.json(decodeAnswer(text, stateOf(res), { allowHybridFuzzy: Boolean(allowHybridFuzzy) }));
        return;
      }
      if (token !== undefined) {
        res.json(decodeValue(token, stateOf(res), { allowHybridFuzzy: Boolean(allowHybridFuzzy) }));
        return;
      }
      res.status(400).json({ error: "Provide token, text, payload, or payloads" });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/roundtrip", async (req, res) => {
    try {
      const {
        datasetId,
        rawText,
        secondaryRawText,
        filename,
        tables: suppliedTables,
        enableHybridSemantic,
        allowHybridFuzzy,
        langsmith,
        langfuse,
        sampleLimit,
        batchSize
      } = req.body as {
        datasetId?: string;
        rawText?: string;
        secondaryRawText?: string;
        filename?: string;
        tables?: SheetTable[];
        enableHybridSemantic?: boolean;
        allowHybridFuzzy?: boolean;
        langsmith?: LangSmithConfig;
        langfuse?: LangfuseConfig;
        sampleLimit?: number;
        batchSize?: number;
      };

      const tables = await resolveRequestTables({ datasetId, tables: suppliedTables, rawText, secondaryRawText, filename }, res);

      const st = stateOf(res);
      const engine = new SwaparangEngine(st);
      const previewCap = Math.max(1, Math.min(25, sampleLimit ?? 8));
      const sheets = [];

      for (const tbl of tables) {
        const t0 = performance.now();
        const cloaked = await engine.cloakTable(tbl, {
          enableHybridSemantic: Boolean(enableHybridSemantic),
          chunkSize: batchSize
        });
        const t1 = performance.now();
        const decoded = decodePayload(cloaked.payload, st, { allowHybridFuzzy: Boolean(allowHybridFuzzy) });
        const t2 = performance.now();

        const handlingByCol = new Map(cloaked.payload.columns.map((c) => [c.name, c.handling]));
        const profileByCol = new Map(cloaked.columns.map((c) => [c.name, c]));
        let exactMatchCells = 0;
        let oneWayCells = 0;
        let mismatchedCells = 0;
        const mismatchSamples: Array<{ rowIndex: number; column: string; original: unknown; cloaked: unknown; decoded: unknown }> = [];
        const colStatsMap = new Map<
          string,
          { cloakedCells: number; exactMatchCells: number; oneWayCells: number; mismatchedCells: number }
        >();
        for (const h of tbl.headers) {
          colStatsMap.set(h, { cloakedCells: 0, exactMatchCells: 0, oneWayCells: 0, mismatchedCells: 0 });
        }

        for (let r = 0; r < tbl.rows.length; r++) {
          const origRow = tbl.rows[r];
          const decRow = decoded.rows[r] ?? {};
          const clkRow = cloaked.cloakedRows[r] ?? {};
          for (const h of tbl.headers) {
            const handling = handlingByCol.get(h);
            const st = colStatsMap.get(h)!;
            const origNorm = origRow[h] === null || origRow[h] === undefined ? "" : String(origRow[h]).trim();
            const clkNorm = clkRow[h] === null || clkRow[h] === undefined ? "" : String(clkRow[h]).trim();
            const decNorm = decRow[h] === null || decRow[h] === undefined ? "" : String(decRow[h]).trim();
            if (origNorm !== clkNorm) st.cloakedCells++;
            if (
              handling === "generalise" ||
              handling === "suppress" ||
              clkNorm.includes("[SUPPRESSED]") ||
              clkNorm.startsWith("[GENERALISED")
            ) {
              oneWayCells++;
              st.oneWayCells++;
              continue;
            }
            if (origNorm === decNorm) {
              exactMatchCells++;
              st.exactMatchCells++;
            } else {
              mismatchedCells++;
              st.mismatchedCells++;
              if (mismatchSamples.length < 10) {
                mismatchSamples.push({
                  rowIndex: r,
                  column: h,
                  original: origRow[h],
                  cloaked: clkRow[h],
                  decoded: decRow[h]
                });
              }
            }
          }
        }

        const perColumnStats = tbl.headers.map((h) => {
          const p = profileByCol.get(h);
          const st = colStatsMap.get(h)!;
          return {
            name: h,
            concept: p?.concept ?? "FreeText",
            method: p?.method ?? "none",
            confidence: p?.confidence ?? 0,
            handling: handlingByCol.get(h) ?? "passthrough",
            action: p?.action ?? "ignore",
            ...st
          };
        });

        const sampleDiffs = tbl.rows.slice(0, previewCap).map((origRow, idx) => ({
          rowIndex: idx,
          original: origRow,
          cloaked: cloaked.cloakedRows[idx],
          decoded: decoded.rows[idx]
        }));

        sheets.push({
          sheetName: tbl.sheetName,
          rowCount: tbl.rows.length,
          chunkCount: cloaked.chunkCount,
          encodeMs: Number((t1 - t0).toFixed(2)),
          decodeMs: Number((t2 - t1).toFixed(2)),
          vaultEpoch: cloaked.payload.vaultEpoch,
          integrity: cloaked.payload.integrity,
          integrityOk: decoded.ok,
          sourceDigestBefore: decoded.sourceDigestExpected,
          sourceDigestAfter: decoded.sourceDigestActual,
          sourceIntegrityMatch: decoded.sourceIntegrityMatch,
          restoredCells: decoded.restoredCount,
          exactMatchCells,
          oneWayCells,
          mismatchedCells,
          perColumnStats,
          unknownTokens: decoded.unknownTokens.slice(0, 20),
          residualWarnings: decoded.residualWarnings.slice(0, 20),
          columns: cloaked.columns,
          payload: cloaked.payload,
          sampleDiffs,
          mismatchSamples
        });
      }

      const [lsReport, lfReport] = await Promise.all([
        traceRoundtripWithLangSmith(
          {
            vaultEpoch: st.vault.epoch,
            vaultSize: st.vault.size(),
            sheets
          },
          langsmith
        ),
        traceRoundtripWithLangfuse(
          {
            vaultEpoch: st.vault.epoch,
            vaultSize: st.vault.size(),
            sheets
          },
          langfuse
        )
      ]);

      res.json({
        ok: true,
        vaultSize: st.vault.size(),
        vaultEpoch: st.vault.epoch,
        auditSummary: st.audit.aggregated(),
        langsmith: lsReport,
        langfuse: lfReport,
        sheets
      });
    } catch (err) {
      res.status(failStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/batch/start", async (req, res) => {
    try {
      const {
        datasetId,
        rawText,
        secondaryRawText,
        filename,
        tables: suppliedTables,
        batchSize,
        enableHybridSemantic,
        allowHybridFuzzy,
        langsmith,
        langfuse,
        sampleLimit
      } = req.body as {
        datasetId?: string;
        rawText?: string;
        secondaryRawText?: string;
        filename?: string;
        tables?: SheetTable[];
        batchSize?: number;
        enableHybridSemantic?: boolean;
        allowHybridFuzzy?: boolean;
        langsmith?: LangSmithConfig;
        langfuse?: LangfuseConfig;
        sampleLimit?: number;
      };

      const tables = guardDataOrRefuse(res, await resolveRequestTables({ datasetId, tables: suppliedTables, rawText, secondaryRawText, filename }, res));
      if (!tables) return;
      const status = batchManager.startJob({
        tables,
        state: stateOf(res),
        owner: userOf(res).id,
        batchSize,
        enableHybridSemantic,
        allowHybridFuzzy,
        langsmith,
        langfuse,
        sampleLimit
      });
      res.status(202).json(status);
    } catch (err) {
      res.status(failStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get("/api/batch/:jobId", (req, res) => {
    const status = batchManager.getStatus(req.params.jobId, userOf(res).id);
    if (!status) {
      res.status(404).json({ error: `Batch job ${req.params.jobId} not found` });
      return;
    }
    res.json(status);
  });

  app.get("/api/batch/:jobId/download", async (req, res) => {
    try {
      const fmt = String(req.query.format || "xlsx") as
        | "csv"
        | "xlsx"
        | "payload"
        | "decoded-csv"
        | "decoded-xlsx"
        | "proof";
      const allowed = new Set(["csv", "xlsx", "payload", "decoded-csv", "decoded-xlsx", "proof"]);
      if (!allowed.has(fmt)) {
        res.status(400).json({ error: "Unsupported format. Use csv, xlsx, payload, decoded-csv, decoded-xlsx, or proof." });
        return;
      }
      const artifact = await batchManager.exportArtifact(req.params.jobId, fmt, userOf(res).id);
      res.setHeader("content-type", artifact.contentType);
      res.setHeader("content-disposition", `attachment; filename="${artifact.filename}"`);
      res.send(artifact.body);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(msg.includes("not found") ? 404 : 400).json({ error: msg });
    }
  });

  app.get("/api/guardrails", (_req, res) => {
    const me = userOf(res);
    const g = guestOf(res);
    res.json({
      // a guest edits their own copy of the defaults, kept in their sandbox
      rules: g ? g.guardRules : guardStore.getRules(),
      userRules: g ? [] : guardStore.getUserRules(me.id),
      canEditGlobal: !!g || me.role === "admin",
      guest: !!g,
      detectors: DETECTORS,
      persisted: g ? false : guardStore.persisted,
      documents: { policy: docPolicyOf(res), types: DOC_TYPES, ocr: !!ocrClient, model: !!documentModel }
    });
  });

  // Documents in images: one action per kind of document (admin)
  app.put("/api/guardrails/documents", (req, res, next) => (guestOf(res) ? next() : requireAdmin(req, res, next)), (req, res) => {
    const g = guestOf(res);
    if (g) {
      const { policy, errors } = validateDocPolicy((req.body as { policy?: unknown })?.policy);
      if (errors.length > 0) {
        res.status(400).json({ error: "Invalid document policy", errors });
        return;
      }
      g.docPolicy = policy;
      res.json({ policy, persisted: false });
      return;
    }
    const { policy, errors } = guardStore.saveDocumentPolicy((req.body as { policy?: unknown })?.policy);
    if (errors.length > 0) {
      res.status(400).json({ error: "Invalid document policy", errors });
      return;
    }
    res.json({ policy, persisted: guardStore.persisted });
  });

  // Try it: what type a document is and what would happen (text, or an image read by the OCR). Nothing is sent.
  app.post("/api/guardrails/documents/test", async (req, res) => {
    const body = (req.body ?? {}) as { text?: unknown; image?: unknown };
    let text = typeof body.text === "string" ? body.text.slice(0, 20_000) : "";
    let read = false;
    if (typeof body.image === "string" && body.image) {
      if (!ocrClient) {
        res.status(400).json({ error: "OCR isn't set up on this server, so images can't be read. Paste the document's text instead." });
        return;
      }
      const img = parseImageDataUrl(body.image) ?? { data: Buffer.from(body.image, "base64") };
      if (img.data.length > 8 * 1024 * 1024) {
        res.status(413).json({ error: "Image is over 8 MB." });
        return;
      }
      try {
        guestCharge(res, guests?.prices.ocrUsd ?? 0);
        text = documentText(mergeRows((await ocrClient.read(img.data)).lines));
        read = true;
      } catch (e) {
        res.status(503).json({ error: `Couldn't read the image: ${(e as Error).message}` });
        return;
      }
    } else if (!text.trim()) {
      res.status(400).json({ error: "Paste a document's text or choose an image." });
      return;
    }
    const policy = docPolicyOf(res);
    const decision = await documentGate(() => policy, documentModel)(text); // as a real request decides
    if (!read) guestCharge(res, guests?.prices.testUsd ?? 0);
    res.json({ ...decision, readFromImage: read, lines: text ? text.split("\n").length : 0, ...guestUsageOf(res) });
  });

  // Your rules: four plain boxes on the Rules page. Everyone can read and try them; admins save them.
  const rulesView = (res: Response) => ({
    hide: hideLines(wordsOf(res)),
    keep: wordsOf(res)?.keep ?? [],
    block: blockLines(wordsOf(res)),
    guidance: wordsOf(res)?.guidance ?? "",
    // the same for everyone on this server: a guest sees the choice and can't change it
    health: userRules?.health ?? "hide",
    canEdit: !!guestOf(res) || userOf(res).role === "admin",
    guest: !!guestOf(res),
    savedTo: guestOf(res) ? "memory" : rulesPath ? "file" : "memory",
    fileName: rulesPath ? path.basename(rulesPath) : undefined,
    checker: !!(process.env.SWAPARANG_DECISION_URL || process.env.SWAPARANG_TEXT_MODEL_URL || opts?.textDetector)
  });
  app.get("/api/rules", (_req, res) => res.json(rulesView(res)));
  app.put("/api/rules", (req, res, next) => (guestOf(res) ? next() : requireAdmin(req, res, next)), (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    let r: UserRules;
    try {
      r = typeof body.file === "string"
        ? parseUserRules(body.file, typeof body.fileName === "string" ? body.fileName : "your file", { allowEmpty: true })
        : rulesFromFields(body as Parameters<typeof rulesFromFields>[0]);
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
      return;
    }
    const g = guestOf(res);
    if (g && wordsHavePattern(r)) {
      res.status(400).json({ error: GUEST_NO_PATTERNS });
      return;
    }
    if (g) {
      g.words = r;
      g.seeder = undefined; // rebuilt with the new words on the next message
    } else saveRules(r);
    res.json(rulesView(res));
  });
  app.get("/api/rules/file", (_req, res) => {
    // a download, never a page: plain markdown, with the type set after attachment() picks its own
    res.attachment("swaparang-rules.md");
    res.setHeader("content-type", "text/markdown; charset=utf-8");
    res.setHeader("x-content-type-options", "nosniff");
    res.send(toMarkdown(userRules));
  });
  // "Try it": what the AI would receive for a message, with the boxes as typed (nothing saved or sent)
  app.post("/api/rules/try", async (req, res) => {
    const body = (req.body ?? {}) as { text?: unknown; draft?: Parameters<typeof rulesFromFields>[0] };
    const text = String(body.text ?? "").slice(0, 5000);
    if (!text.trim()) {
      res.status(400).json({ error: "Type a message to try." });
      return;
    }
    let r = wordsOf(res);
    if (body.draft) {
      try {
        r = rulesFromFields(body.draft);
      } catch (e) {
        res.status(400).json({ error: (e as Error).message });
        return;
      }
      if (guestOf(res) && wordsHavePattern(r)) {
        res.status(400).json({ error: GUEST_NO_PATTERNS });
        return;
      }
    }
    const block = blockGuardRules(r);
    const ev = block.length ? evaluateText(text, "query", block) : undefined;
    if (ev?.blocked) {
      res.json({ blocked: true, word: ev.findings.find((f) => f.action === "block")?.preview ?? "" });
      return;
    }
    // the saved guardrails too (redact and block), so this shows what would really leave
    guestCharge(res, guests?.prices.testUsd ?? 0);
    const guarded = evaluateText(text, "query", guestOf(res) ? guestOf(res)!.guardRules : guardStore.effectiveRules(userOf(res).id));
    if (guarded.blocked) {
      const rule = guarded.blockedBy;
      res.json({ blocked: true, rule: rule?.name ?? "", message: rule?.message ?? "", word: guarded.findings.find((f) => f.action === "block")?.preview ?? "" });
      return;
    }
    const scratch = new SwaparangState({ salt: crypto.randomBytes(16).toString("hex") });
    if (r?.hide.length) await textModelSeeder(hideDetector(r))([guarded.text], scratch);
    const enc = await encodeText(guarded.text, scratch, { health: { keep: body.draft && !guestOf(res) && r?.health ? r.health === "keep" : undefined } });
    const redacted = guarded.findings.filter((f) => f.action === "redact").length;
    res.json({ blocked: false, aiSees: enc.cloaked, hidden: scratch.vault.size(), redacted });
  });

  // Personal rules: any signed-in user, applied to their own requests only
  app.put("/api/guardrails/mine", (req, res) => {
    const { rules, errors } = guardStore.saveUserRules(userOf(res).id, (req.body as { rules?: unknown })?.rules);
    if (errors.length > 0) {
      res.status(400).json({ error: "Invalid guardrail rules", errors });
      return;
    }
    res.json({ userRules: rules, persisted: guardStore.persisted });
  });

  app.put("/api/guardrails", (req, res, next) => (guestOf(res) ? next() : requireAdmin(req, res, next)), (req, res) => {
    const g = guestOf(res);
    if (g) {
      const { rules, errors } = validateRules((req.body as { rules?: unknown })?.rules);
      if (errors.length > 0) {
        res.status(400).json({ error: "Invalid guardrail rules", errors });
        return;
      }
      if (guardRulesHavePattern(rules)) {
        res.status(400).json({ error: GUEST_NO_PATTERNS });
        return;
      }
      g.guardRules = rules;
      res.json({ rules, persisted: false });
      return;
    }
    const { rules, errors } = guardStore.save((req.body as { rules?: unknown })?.rules);
    if (errors.length > 0) {
      res.status(400).json({ error: "Invalid guardrail rules", errors });
      return;
    }
    warmModels(rules);
    res.json({ rules, persisted: guardStore.persisted });
  });

  app.get("/api/guardrails/model-status", async (_req, res) => {
    res.json(await guardModelStatus());
  });

  app.post("/api/guardrails/reset", (req, res, next) => (guestOf(res) ? next() : requireAdmin(req, res, next)), (_req, res) => {
    const g = guestOf(res);
    if (g) {
      g.guardRules = structuredClone(DEFAULT_RULES);
      res.json({ rules: g.guardRules, persisted: false });
      return;
    }
    res.json({ rules: guardStore.reset(), persisted: guardStore.persisted });
  });

  // Dry run: evaluate text against the saved rules, or against draft rules from the designer
  app.post("/api/guardrails/test", async (req, res) => {
    const body = req.body as { text?: unknown; scope?: unknown; rules?: unknown; userRules?: unknown };
    const text = typeof body.text === "string" ? body.text.slice(0, 100_000) : "";
    const scope: GuardScope = body.scope === "data" || body.scope === "response" ? body.scope : "query";
    const me = userOf(res);
    // Draft organisation rules only count for admins; everyone can try a draft of their own rules
    const g = guestOf(res);
    if (g) guestCharge(res, guests?.prices.testUsd ?? 0);
    let orgRules = g ? g.guardRules : guardStore.getRules();
    if (body.rules !== undefined && (me.role === "admin" || g)) {
      const draft = validateRules(body.rules);
      if (draft.errors.length > 0) {
        res.status(400).json({ error: "Invalid guardrail rules", errors: draft.errors });
        return;
      }
      if (g && guardRulesHavePattern(draft.rules)) {
        res.status(400).json({ error: GUEST_NO_PATTERNS });
        return;
      }
      orgRules = draft.rules;
    }
    let mine = g ? [] : guardStore.getUserRules(me.id);
    if (body.userRules !== undefined) {
      const draft = validateUserRules(body.userRules);
      if (draft.errors.length > 0) {
        res.status(400).json({ error: "Invalid guardrail rules", errors: draft.errors });
        return;
      }
      if (g && guardRulesHavePattern(draft.rules)) {
        res.status(400).json({ error: GUEST_NO_PATTERNS });
        return;
      }
      mine = draft.rules;
    }
    const rules = [...orgRules, ...mine];
    const ev = evaluateText(text, scope, rules);
    let { blocked, findings, text: out } = ev;
    let blockedBy = ev.blockedBy?.name;
    const modelChecks: Array<{ ruleName: string; model: string; score?: number; ms: number; error?: string }> = [];
    if (!blocked && out.trim() && scope !== "response") {
      for (const rule of rules.filter((r) => isModelRule(r) && r.scopes.includes(scope))) {
        const r = await modelCheckText(out, scope, rule, classify);
        modelChecks.push({ ruleName: rule.name, model: rule.model || "default", score: r.finding?.score, ms: r.ms, error: r.error });
        if (r.finding) findings = [...findings, r.finding];
        if (r.text !== undefined) out = r.text;
        if (r.block) {
          blocked = true;
          blockedBy = rule.name;
          break;
        }
      }
    }
    res.json({ scope, blocked, blockedBy, findings, text: out, modelChecks });
  });

  app.get("/api/metrics", (req, res) => {
    const limit = Number(req.query.limit) || 50;
    // an admin sees every run, everyone else their own
    const me = userOf(res);
    res.json(metricsStore.snapshot(limit, me.role === "admin" ? undefined : me.id));
  });

  // ---------- review queue (unsure words -> labels -> fine-tuning rows) ----------
  const needQueue = (res: Response) => {
    if (reviewQueue) return reviewQueue;
    res.status(404).json({ error: "The review queue is off. Set SWAPARANG_REVIEW_CAPTURE=1 to turn it on." });
    return undefined;
  };
  app.get("/api/review", requireAdmin, (req, res) => {
    if (!reviewQueue) return res.json({ enabled: false });
    const status = ["open", "judged", "labelled"].includes(String(req.query.status)) ? (String(req.query.status) as ReviewStatus) : undefined;
    res.json({
      enabled: true,
      counts: reviewQueue.counts(),
      band: reviewQueue.band,
      ttlDays: reviewQueue.ttlMs / 86_400_000,
      judge: judgeConfig ? { model: judgeConfig.model, sees: judgeSeesClear(judgeConfig) ? "clear" : "masked" } : null,
      items: reviewQueue.list({ status }).slice(0, 500).map((i) => ({ ...i, status: statusOf(i) }))
    });
  });
  // anyone signed in can report a word Swaparang missed or hid wrongly; only admins see the queue
  app.post("/api/review/report", (req, res) => {
    const q = needQueue(res);
    if (!q) return;
    try {
      const item = q.report({ ...req.body, by: userOf(res)?.username });
      res.json({ ok: true, id: item.id });
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });
  app.put("/api/review/:id/label", requireAdmin, (req, res) => {
    const q = needQueue(res);
    if (!q) return;
    try {
      res.json({ ok: true, item: q.setLabel(req.params.id, req.body ?? {}, `admin:${userOf(res)?.username ?? "admin"}`) });
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });
  // image lines: what the line really says
  app.put("/api/review/:id/fix", requireAdmin, (req, res) => {
    const q = needQueue(res);
    if (!q) return;
    try {
      res.json({ ok: true, item: q.setFix(req.params.id, req.body?.text, `admin:${userOf(res)?.username ?? "admin"}`) });
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });
  app.delete("/api/review/:id/label", requireAdmin, (req, res) => {
    const q = needQueue(res);
    if (!q) return;
    try {
      res.json({ ok: true, item: q.clearLabel(req.params.id) });
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });
  app.delete("/api/review/:id", requireAdmin, (req, res) => {
    const q = needQueue(res);
    if (!q) return;
    res.json({ ok: q.remove(req.params.id) });
  });
  // ask the judge model about open items (one by one; a few at a time from the page)
  app.post("/api/review/judge", requireAdmin, async (req, res) => {
    const q = needQueue(res);
    if (!q) return;
    if (!judgeConfig) return res.status(400).json({ error: "No judge model. Set SWAPARANG_REVIEW_JUDGE_URL and SWAPARANG_REVIEW_JUDGE_MODEL." });
    const ids: string[] = (Array.isArray(req.body?.ids) ? req.body.ids.map(String) : q.list({ status: "open" }).map((i) => i.id)).filter((id: string) => q.get(id)?.source !== "ocr");
    const limit = Math.min(Math.max(Number(req.body?.limit) || 10, 1), 50);
    const done: string[] = [];
    const errors: string[] = [];
    const known = knownPersonal(q.list());
    for (const id of ids.slice(0, limit)) {
      const item = q.get(id);
      if (!item) continue;
      try {
        q.setJudge(id, await judgeItem(judgeConfig, item, fetch, known));
        done.push(id);
      } catch (e) {
        errors.push((e as Error).message);
      }
    }
    res.json({ ok: errors.length === 0, judged: done.length, errors: [...new Set(errors)], counts: q.counts() });
  });
  // fine-tuning rows (stand-ins only), in the decision model's prompt layout; ?judged=0 = people's labels only
  app.get("/api/review/export.jsonl", requireAdmin, async (req, res) => {
    const q = needQueue(res);
    if (!q) return;
    const rows = await trainingRows(q.list(), { judged: req.query.judged !== "0" });
    res.setHeader("content-type", "application/x-ndjson; charset=utf-8");
    res.setHeader("content-disposition", `attachment; filename="swaparang-review-${new Date().toISOString().slice(0, 10)}.jsonl"`);
    res.send(rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""));
  });

  // OCR fine-tuning rows: line image + true text. Real pixels and text: for the training machine only
  app.get("/api/review/export-ocr.jsonl", requireAdmin, (_req, res) => {
    const q = needQueue(res);
    if (!q) return;
    const rows = ocrRows(q.list());
    res.setHeader("content-type", "application/x-ndjson; charset=utf-8");
    res.setHeader("content-disposition", `attachment; filename="swaparang-ocr-${new Date().toISOString().slice(0, 10)}.jsonl"`);
    res.send(rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""));
  });

  app.post("/api/metrics/clear", requireAdmin, (_req, res) => {
    metricsStore.clear();
    res.json({ ok: true });
  });

  app.get("/api/vault", (_req, res) => {
    const st = stateOf(res);
    res.json({
      epoch: st.vault.epoch,
      size: st.vault.size(),
      promptCacheSize: st.promptCache.size(),
      answerCacheSize: st.answerCache.size(),
      // Never expose real values over HTTP — only the synthetic side of each mapping
      records: st.vault.allRecords().map(({ fake, concept, handling }) => ({ fake, concept, handling })),
      auditSummary: st.audit.aggregated()
    });
  });

  app.post("/api/vault/clear", (_req, res) => {
    const st = stateOf(res); // the asker's own vault, nobody else's
    st.clearAll();
    res.json({ ok: true, epoch: st.vault.epoch, size: 0 });
  });

  // Dedicated variant routes serving the SPA directly at /v1, /v2, /v3
  app.get(["/v1", "/v2", "/v3"], (_req, res) => {
    res.sendFile(path.join(publicDir, "index.html"));
  });

  return { app, state, gatewayStore, mcpHttp };
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const port = Number(process.env.PORT || 8787);
  // Loopback only by default; Docker sets HOST=0.0.0.0 inside the container
  const host = process.env.HOST || "127.0.0.1";
  const { app, gatewayStore, mcpHttp } = createApp();
  const server = app.listen(port, host, () => {
    console.log(`Swaparang Superharness listening on http://${host}:${port} (variants: /v1, /v2, /v3)`);
  });
  // Graceful stop (docker stop / restart): save usage counters, close MCP sessions, finish open requests
  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[swaparang] ${signal}: saving state and shutting down`);
    gatewayStore.flush();
    void mcpHttp?.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 8000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}
