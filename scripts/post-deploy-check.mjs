#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Safe post-deploy check for a Swaparang server. Read-mostly: it needs a normal Swaparang key (not the admin
 * password), uses about 6 metered calls on that key, and deletes the temporary files it uploads.
 * It never prints the key and sends only made-up sample data.
 *
 *   From your laptop:   SWAPARANG_CHECK_KEY=swp_... node scripts/post-deploy-check.mjs https://swaparang.example.com
 *   On the VM:          docker compose exec -e SWAPARANG_CHECK_KEY=swp_... cloak node scripts/post-deploy-check.mjs https://<domain>
 *
 * Inside the Swaparang container it also checks the server itself: non-root user, writable data folder,
 * secrets set, free disk, and that the bundled models answer.
 * Options: --no-chat (skip the chat round trip), --insecure (self-signed certificates, local tests only)
 * Exit code 1 when any check fails.
 */
import crypto from "node:crypto";
import fs from "node:fs";

const args = process.argv.slice(2);
// settings under the old name (CLOAK_*) still work
for (const [k, v] of Object.entries(process.env)) if (v && k.startsWith("CLOAK_")) process.env[`SWAPARANG_${k.slice(6)}`] ||= v;
const base = (args.find((a) => /^https?:\/\//.test(a)) ?? process.env.SWAPARANG_CHECK_URL ?? "").replace(/\/+$/, "");
const key = process.env.SWAPARANG_CHECK_KEY ?? "";
if (args.includes("--insecure")) process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
if (!base || !key.startsWith("swp_")) {
  console.error("Usage: SWAPARANG_CHECK_KEY=swp_... node scripts/post-deploy-check.mjs https://<your-domain> [--no-chat] [--insecure]");
  process.exit(2);
}

const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const warn = (name, detail) => console.log(`WARN  ${name}${detail ? `  (${detail})` : ""}`);
const auth = { authorization: `Bearer ${key}` };
const safe = async (fn) => {
  try {
    return await fn();
  } catch (err) {
    return { error: String(err?.cause?.code ?? err?.message ?? err) };
  }
};

// Made-up sample people: the check passes only if none of these come back from swaparang_file
const SAMPLE = ["Aarav Sharma", "Priya Nair", "aarav.sharma@acmecorp.in", "+919876543210", "ABCDE1234F"];
const tag = crypto.randomBytes(3).toString("hex");
const fileName = `swaparang-check-${tag}.csv`;
const letterName = `swaparang-check-${tag}-letter.txt`;

// process.exitCode instead of process.exit(): exiting while sockets close crashes Node on Windows
async function main() {
  console.log(`Swaparang post-deploy check: ${base}\n`);

  // ---------- 1. HTTPS and headers
  const root = await safe(() => fetch(`${base}/`));
  if (base.startsWith("https://")) {
    check("site reachable over HTTPS with a valid certificate", root.ok === true, root.error ?? `HTTP ${root.status}`);
    if (root.headers) {
      check("HSTS header", !!root.headers.get("strict-transport-security"));
      check("nosniff header", root.headers.get("x-content-type-options") === "nosniff");
      check("no server software headers", !root.headers.get("x-powered-by") && !root.headers.get("server"));
    }
    if (new URL(base).port) {
      warn("HTTP-to-HTTPS redirect not checked", "the URL has a custom port; check the plain HTTP port by hand");
    } else {
      const http = await safe(() => fetch(base.replace(/^https:/, "http:") + "/", { redirect: "manual" }));
      check("plain HTTP redirects to HTTPS", [301, 302, 307, 308].includes(http.status) && /^https:/.test(http.headers?.get("location") ?? ""), http.error ?? `HTTP ${http.status}`);
    }
  } else {
    check("site reachable", root.ok === true, root.error ?? `HTTP ${root.status}`);
    warn("HTTPS, certificate and security headers not checked", "plain HTTP URL; use the public https:// address to check what users get");
  }

  // ---------- 2. Access control
  check("admin API refuses requests without a session", (await safe(() => fetch(`${base}/api/gateway`))).status === 401);
  check("workspace refuses requests without a key", (await safe(() => fetch(`${base}/v1/workspace/files`))).status === 401);
  const noKeyMcp = await safe(() =>
    fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "check", version: "1" } } })
    })
  );
  check("MCP refuses requests without a key", noKeyMcp.status === 401);

  // ---------- 3. The key, quota and models
  const usageRes = await safe(() => fetch(`${base}/v1/usage`, { headers: auth }));
  const usage = usageRes.ok ? await usageRes.json() : undefined;
  check("key accepted", !!usage, usageRes.error ?? `HTTP ${usageRes.status}`);
  if (!usage) {
    console.log("\nStopping: the key was not accepted. Create one on the Gateway card.");
    return 1;
  }
  const remaining = usage.remaining;
  check("quota leaves room for this check", remaining === null || remaining >= 8, remaining === null ? "unlimited" : `${remaining} calls left this month`);
  const modelsRes = await safe(() => fetch(`${base}/v1/models`, { headers: auth }));
  const models = modelsRes.ok ? ((await modelsRes.json()).data ?? []).map((m) => m.id) : [];
  check("models listed for the key's connection", models.length > 0, models.slice(0, 5).join(", ") || modelsRes.error || `HTTP ${modelsRes.status}`);

  // ---------- 4. Chat round trip (1 metered call)
  if (!args.includes("--no-chat")) {
    const t0 = Date.now();
    const chat = await safe(() =>
      fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", ...auth },
        body: JSON.stringify({ model: "default", max_tokens: 60, messages: [{ role: "user", content: "Write one short sentence greeting Aarav Sharma (aarav.sharma@acmecorp.in) by full name." }] }),
        signal: AbortSignal.timeout(120_000)
      })
    );
    const body = chat.ok ? await chat.json() : undefined;
    const reply = body?.choices?.[0]?.message?.content ?? "";
    check("chat: values cloaked on the way out and restored in the reply", !!body && Number(chat.headers.get("x-swaparang-values-replaced")) > 0, `${Date.now() - t0} ms, ${chat.headers?.get("x-swaparang-values-replaced") ?? 0} values replaced${chat.error ? `, ${chat.error}` : ""}`);
    if (body && !reply.includes("Aarav")) warn("the model's reply did not use the name", "fine if the model rephrased; the round trip itself worked");
  }

  // ---------- 5. Workspace + remote MCP (about 4 metered calls), cleaned up afterwards
  const csv = "Customer,Email,Phone,PAN,Segment\n" +
    "Aarav Sharma,aarav.sharma@acmecorp.in,+919876543210,ABCDE1234F,Gold\n" +
    "Priya Nair,priya.nair@fintechlabs.io,+919811223344,PQRSN6789K,Platinum\n";
  const form = new FormData();
  form.append("file", new Blob([csv]), fileName);
  const up = await safe(() => fetch(`${base}/v1/workspace/files`, { method: "POST", headers: auth, body: form }));
  check("upload a sample file to the workspace", up.status === 200, up.error ?? `HTTP ${up.status}`);

  let mcpOk = false;
  try {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
    const client = new Client({ name: "swaparang-post-deploy-check", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: auth } }));
    const tools = (await client.listTools()).tools.map((t) => t.name);
    check("MCP session opens and lists Swaparang's tools", ["swaparang_file", "reveal_to_file", "list_files"].every((n) => tools.includes(n)), `${tools.length} tools`);
    const t0 = Date.now();
    const res = await client.callTool({ name: "swaparang_file", arguments: { path: fileName } });
    const text = res.content.map((c) => c.text ?? "").join("\n");
    const leaked = SAMPLE.filter((s) => text.includes(s));
    check("swaparang_file returns no real values", !res.isError && leaked.length === 0, `${Date.now() - t0} ms${leaked.length ? `, leaked: ${leaked.join(", ")}` : ""}`);
    if (/Gold/.test(text) && /Platinum/.test(text)) check("non-personal column stays readable", true);
    else warn("a non-personal column was hidden", "over-hiding, not a leak: a local-model verdict or this account's vault treats a category word as personal; an admin can reset the account's vault");
    const fake = text.split("\n")[2]?.split(",")[0] ?? "";
    await client.callTool({ name: "reveal_to_file", arguments: { path: letterName, content: `Dear ${fake}, this is a deployment check.` } });
    const letter = await (await fetch(`${base}/v1/workspace/files/${letterName}`, { headers: auth })).text();
    check("reveal_to_file restores the real value (download works)", letter === "Dear Aarav Sharma, this is a deployment check.");
    await client.close();
    mcpOk = true;
  } catch (err) {
    check("remote MCP works", false, String(err?.message ?? err).slice(0, 160));
  }
  for (const name of [fileName, letterName]) await safe(() => fetch(`${base}/v1/workspace/files/${encodeURIComponent(name)}`, { method: "DELETE", headers: auth }));
  const after = await safe(() => fetch(`${base}/v1/workspace/files`, { headers: auth }).then((r) => r.json()));
  check("temporary files removed", !(after.files ?? []).some((f) => f.name.startsWith(`swaparang-check-${tag}`)));

  const usageAfter = await safe(() => fetch(`${base}/v1/usage`, { headers: auth }).then((r) => r.json()));
  if (usageAfter.usage) check("metering counted this check's calls", usageAfter.usage.chat + usageAfter.usage.mcp > usage.usage.chat + usage.usage.mcp, `chat ${usage.usage.chat}->${usageAfter.usage.chat}, mcp ${usage.usage.mcp}->${usageAfter.usage.mcp}`);

  // ---------- 6. Server-side checks (only inside the Swaparang container)
  if (fs.existsSync("/.dockerenv") && fs.existsSync("/app/dist/server.js")) {
    console.log("\nInside the Swaparang container:");
    check("runs as a non-root user", typeof process.getuid === "function" && process.getuid() !== 0, `uid ${process.getuid?.()}`);
    const dataDir = process.env.SWAPARANG_VAULT_PATH ? process.env.SWAPARANG_VAULT_PATH.replace(/\/[^/]+$/, "") : "/data/vault";
    const probe = `${dataDir}/.write-check-${tag}`;
    const writable = await safe(() => { fs.writeFileSync(probe, "ok"); fs.unlinkSync(probe); return true; });
    check("data folder writable", writable === true, dataDir);
    check("vault passphrase and gateway secret set", (process.env.SWAPARANG_VAULT_PASSPHRASE ?? "").length >= 16 && (process.env.SWAPARANG_GATEWAY_SECRET ?? "").length >= 16);
    check("admin reset switched off", !/^(1|true|yes)$/i.test(process.env.SWAPARANG_ADMIN_RESET ?? ""), "remove SWAPARANG_ADMIN_RESET from .env after a reset");
    const stat = await safe(() => fs.promises.statfs(dataDir));
    if (stat.bavail !== undefined) {
      const freeGb = (stat.bavail * stat.bsize) / 1024 ** 3;
      check("free disk for data and logs", freeGb >= 2, `${freeGb.toFixed(1)} GB free`);
    }
    const llm = process.env.LMSTUDIO_BASE_URL;
    if (llm) {
      const want = [...new Set([process.env.SWAPARANG_BOOTSTRAP_LLM_MODEL, process.env.LMSTUDIO_GUARD_MODEL, process.env.SWAPARANG_CLASSIFIER_MODEL].filter(Boolean))];
      const have = await safe(() => fetch(`${llm.replace(/\/+$/, "")}/models`, { signal: AbortSignal.timeout(5000) }).then((r) => r.json()).then((j) => (j.data ?? []).map((m) => m.id)));
      const missing = Array.isArray(have) ? want.filter((m) => !have.some((h) => h === m || h === `${m}:latest`)) : want;
      check("bundled models downloaded", Array.isArray(have) && missing.length === 0, Array.isArray(have) ? (missing.length ? `missing: ${missing.join(", ")}` : want.join(", ")) : have.error);
    }
  }

  const failed = results.filter((ok) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed${mcpOk ? "" : " (MCP part incomplete)"}`);
  return failed ? 1 : 0;
}

process.exitCode = await main();
