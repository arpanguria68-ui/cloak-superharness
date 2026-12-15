// SPDX-License-Identifier: AGPL-3.0-only
import { ProviderConfig } from "./types.js";
import { trimTrailingSlashes } from "./text-util.js";

export interface OutboundModelRequest {
  provider: ProviderConfig["provider"];
  endpoint: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export interface ModelCallResult {
  rawText: string;
  outboundRequest: OutboundModelRequest;
  usage?: Record<string, unknown>;
}

function redactHeadersForTrace(headers: Record<string, string>): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "authorization" || k.toLowerCase() === "x-api-key") {
      safe[k] = v ? `${v.slice(0, 10)}***REDACTED***` : "";
    } else {
      safe[k] = v;
    }
  }
  return safe;
}

const PROVIDER_KINDS: ReadonlyArray<ProviderConfig["provider"]> = ["mock", "openai", "anthropic", "lmstudio"];

/**
 * Checks a provider config from a request body. Returns an error message, or null when it is usable.
 * Without this, a missing or unknown `provider` fell through to the OpenAI-compatible branch and the
 * server made an outbound call with no key.
 */
/**
 * Whether the built-in mock model (canned answers, no real model) may be used. Showcase and
 * production servers set SWAPARANG_ALLOW_MOCK=0 so every answer comes from a real model.
 */
export function mockAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return !/^(0|false|no|off)$/i.test((env.SWAPARANG_ALLOW_MOCK ?? "").trim());
}

export function providerConfigError(cfg: unknown): string | null {
  if (cfg === undefined || cfg === null) return null; // caller applies its default
  if (typeof cfg !== "object" || Array.isArray(cfg)) {
    return 'provider must be an object such as { "provider": "mock" }';
  }
  const kind = (cfg as { provider?: unknown }).provider;
  if (typeof kind !== "string" || !PROVIDER_KINDS.includes(kind as ProviderConfig["provider"])) {
    return `provider.provider must be one of: ${PROVIDER_KINDS.join(", ")}`;
  }
  if (kind === "mock" && !mockAllowed()) {
    return "the mock model is turned off on this server (SWAPARANG_ALLOW_MOCK=0); choose a real provider";
  }
  return null;
}

export async function callLlmProvider(
  config: ProviderConfig,
  systemPrompt: string,
  userPrompt: string,
  opts?: { enableAnthropicPromptCache?: boolean }
): Promise<ModelCallResult> {
  const configError = providerConfigError(config ?? {});
  if (configError) throw new Error(configError);
  const temperature = config.temperature ?? 0.2;
  const maxTokens = config.maxTokens ?? 2048;

  if (config.provider === "mock") {
    const outboundRequest: OutboundModelRequest = {
      provider: "mock",
      endpoint: "local://mock-llm",
      headers: { "content-type": "application/json" },
      body: {
        model: config.model || "swaparang-echo-sim-v1",
        system: systemPrompt,
        messages: [{ role: "user", content: userPrompt }]
      }
    };
    const rawText = generateMockCloakedAnswer(userPrompt);
    return { rawText, outboundRequest, usage: { prompt_tokens_est: Math.ceil((systemPrompt.length + userPrompt.length) / 4) } };
  }

  if (config.provider === "anthropic") {
    const base = trimTrailingSlashes(config.baseUrl || "https://api.anthropic.com");
    const endpoint = `${base}/v1/messages`;
    const apiKey = config.apiKey || process.env.ANTHROPIC_API_KEY || "";
    if (!apiKey) {
      throw new Error("Anthropic API key is missing. Provide apiKey in UI or set ANTHROPIC_API_KEY.");
    }

    const systemBlock = opts?.enableAnthropicPromptCache
      ? [{ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }]
      : systemPrompt;

    const body = {
      model: config.model || "claude-3-5-haiku-latest",
      max_tokens: maxTokens,
      temperature,
      system: systemBlock,
      messages: [{ role: "user", content: userPrompt }]
    };

    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01"
    };

    const res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body)
    });

    if (!res.ok) {
      const errTxt = await res.text();
      throw new Error(`Anthropic API error (${res.status}): ${errTxt.slice(0, 400)}`);
    }

    const json = (await res.json()) as {
      content?: Array<{ type: string; text?: string }>;
      usage?: Record<string, unknown>;
    };
    const rawText = (json.content ?? [])
      .filter((c) => c.type === "text" && c.text)
      .map((c) => c.text)
      .join("\n");

    return {
      rawText,
      outboundRequest: { provider: "anthropic", endpoint, headers: redactHeadersForTrace(headers), body },
      usage: json.usage
    };
  }

  // OpenAI-compatible or LM Studio
  const base = resolveLlmBaseUrl(config.provider, config.baseUrl);
  const endpoint = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
  const apiKey = config.apiKey || process.env.OPENAI_API_KEY || (config.provider === "lmstudio" ? "lm-studio" : "");

  if (config.provider === "openai" && !apiKey) {
    throw new Error("OpenAI-compatible API key is missing. Provide apiKey in UI or set OPENAI_API_KEY.");
  }

  const headers: Record<string, string> = {
    "content-type": "application/json"
  };
  if (apiKey) headers["authorization"] = `Bearer ${apiKey}`;

  const body = {
    model: config.model || (config.provider === "lmstudio" ? "local-model" : "gpt-4o-mini"),
    temperature,
    max_tokens: maxTokens,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt }
    ]
  };

  const res = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    const errTxt = await res.text();
    throw new Error(`${config.provider} API error (${res.status}): ${errTxt.slice(0, 400)}`);
  }

  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string; reasoning_content?: string }; finish_reason?: string }>;
    usage?: Record<string, unknown>;
  };
  const firstChoice = json.choices?.[0];
  let rawText = firstChoice?.message?.content ?? "";
  if (!rawText.trim() && firstChoice?.message?.reasoning_content) {
    rawText =
      `[Model "${body.model}" spent its max_tokens=${maxTokens} budget in reasoning (${firstChoice.finish_reason ?? "stopped"}) without emitting final content. Increase Max Tokens or use a non-thinking model.]\n\n` +
      firstChoice.message.reasoning_content;
  }

  return {
    rawText,
    outboundRequest: { provider: config.provider, endpoint, headers: redactHeadersForTrace(headers), body },
    usage: json.usage
  };
}

export function resolveLlmBaseUrl(provider: ProviderConfig["provider"], configBaseUrl?: string): string {
  const envLm = process.env.LMSTUDIO_BASE_URL || "http://localhost:1234/v1";
  if (provider === "lmstudio") {
    const trimmed = configBaseUrl?.trim();
    if (!trimmed) return trimTrailingSlashes(envLm);
    // Inside Docker (LMSTUDIO_BASE_URL=http://host.docker.internal:...), rewrite browser-supplied localhost to host.docker.internal
    if (/host\.docker\.internal/i.test(envLm) && /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?/i.test(trimmed)) {
      return trimTrailingSlashes(trimmed.replace(/^(https?:\/\/)(?:localhost|127\.0\.0\.1)/i, "$1host.docker.internal"));
    }
    return trimTrailingSlashes(trimmed);
  }
  const defaultBase = process.env.OPENAI_BASE_URL || "https://api.openai.com/v1";
  return trimTrailingSlashes(configBaseUrl || defaultBase);
}

export async function callLmStudioEmbeddings(
  texts: string[],
  opts?: { baseUrl?: string; model?: string; apiKey?: string }
): Promise<number[][] | null> {
  if (texts.length === 0) return [];
  const base = resolveLlmBaseUrl("lmstudio", opts?.baseUrl);
  const endpoint = `${base}/embeddings`;
  const model = opts?.model || process.env.LMSTUDIO_EMBED_MODEL || "text-embedding-nomic-embed-text-v1.5";
  const batchSize = 32;
  // Rows don't change between questions: embed each (cloaked) text once per model
  const keyOf = (t: string) => `${base}\u0000${model}\u0000${t}`;
  const missing = [...new Set(texts.filter((t) => !embeddingCache.has(keyOf(t))))];
  const allEmbeddings: number[][] = [];
  try {
    for (let i = 0; i < missing.length; i += batchSize) {
      const slice = missing.slice(i, i + batchSize);
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(opts?.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {})
        },
        body: JSON.stringify({ model, input: slice }),
        signal: AbortSignal.timeout(15000)
      });
      if (!res.ok) return null;
      const json = (await res.json()) as { data?: Array<{ embedding: number[] }> };
      if (!json.data || json.data.length !== slice.length) return null;
      json.data.forEach((d, k) => allEmbeddings.push(d.embedding) && embeddingCache.set(keyOf(slice[k]), d.embedding));
    }
    const out = texts.map((t) => embeddingCache.get(keyOf(t))!);
    while (embeddingCache.size > EMBED_CACHE_MAX) embeddingCache.delete(embeddingCache.keys().next().value!);
    return out;
  } catch {
    return null;
  }
}

const EMBED_CACHE_MAX = 50_000;
const embeddingCache = new Map<string, number[]>();

/**
 * The model the Playground should start on when local models are reachable: SWAPARANG_PLAYGROUND_MODEL when it
 * is served, else the first chat model, skipping embedding models and the fine-tuned decision model (a
 * classifier, not a chat model).
 */
export function pickPlaygroundModel(models: string[], env: NodeJS.ProcessEnv = process.env): string | null {
  const wanted = env.SWAPARANG_PLAYGROUND_MODEL?.trim();
  if (wanted && models.includes(wanted)) return wanted;
  const skip = new Set([env.SWAPARANG_DECISION_MODEL, env.SWAPARANG_TEXT_MODEL].filter(Boolean) as string[]);
  return models.find((m) => !/embed/i.test(m) && !skip.has(m)) ?? null;
}

export async function checkLmStudioHealth(baseUrl?: string): Promise<{ reachable: boolean; models: string[] }> {
  const base = trimTrailingSlashes(baseUrl || process.env.LMSTUDIO_BASE_URL || "http://localhost:1234/v1");
  try {
    const res = await fetch(`${base}/models`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return { reachable: false, models: [] };
    const json = (await res.json()) as { data?: Array<{ id: string }> };
    return { reachable: true, models: (json.data ?? []).map((m) => m.id) };
  } catch {
    return { reachable: false, models: [] };
  }
}

/**
 * Simulates a realistic LLM reply strictly over the cloaked payload so users can test
 * end-to-end cloak -> outbound -> decode locally without spending tokens or configuring keys.
 */
function generateMockCloakedAnswer(cloakedUserPrompt: string): string {
  const rowMatches = [...cloakedUserPrompt.matchAll(/\[(S\d+!R\d+|R\d+)\][^\n]*/g)].map((m) => m[0]);
  const emails = [...cloakedUserPrompt.matchAll(/\b[a-z0-9._%+-]+@example\.(?:com|in|org)\b/gi)].map((m) => m[0]);
  const phones = [...cloakedUserPrompt.matchAll(/\+91\d{10}\b/g)].map((m) => m[0]);
  const names = [...cloakedUserPrompt.matchAll(/"(?:Full Name|Customer Name|Name)"\s*:\s*"([^"]+)"/gi)].map((m) => m[1]);

  if (rowMatches.length === 0 && names.length === 0) {
    return `Simulated cloaked response: Processed query "${cloakedUserPrompt.slice(0, 120)}". No uncloaked PII was observed in the request.`;
  }

  const lines: string[] = [];
  lines.push("Summary from cloaked records (mock LLM saw ONLY synthetic tokens):");
  const top = rowMatches.slice(0, 4);
  if (top.length > 0) {
    for (const line of top) {
      const tag = line.match(/^\[(S\d+!R\d+|R\d+)\]/)?.[0] ?? "";
      // Deliberately format one phone with space/hyphen and add possessive on name to exercise Variant 2/3 hybrid decode!
      const nameInLine = line.match(/"(?:Full Name|Customer Name|Name|PersonName)"\s*:\s*"([^"]+)"/i)?.[1];
      const emailInLine = line.match(/\b[a-z0-9._%+-]+@example\.(?:com|in|org)\b/i)?.[0];
      const phoneInLine = line.match(/\+91\d{10}\b/)?.[0];
      const formattedPhone = phoneInLine ? `${phoneInLine.slice(0, 3)} ${phoneInLine.slice(3, 8)}-${phoneInLine.slice(8)}` : undefined;
      const parts = [
        tag,
        nameInLine ? `**${nameInLine}'s** record` : "Record",
        emailInLine ? `contactable at ${emailInLine}` : "",
        formattedPhone ? `(tel: ${formattedPhone})` : ""
      ].filter(Boolean);
      lines.push(`- ${parts.join(" ")}`);
    }
  } else {
    lines.push(`- Matched synthetic profiles: ${names.slice(0, 3).join(", ") || emails.slice(0, 3).join(", ") || phones.slice(0, 3).join(", ")}`);
  }

  return lines.join("\n");
}
