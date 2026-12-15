// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The chat page swaparang-gateway serves at its own address: paste the swp_ key, chat through the
 * gateway, and see what the AI service received. Plain files, no build step, nothing loaded from
 * other sites. The key stays in this browser tab (sessionStorage) and is sent only to this gateway.
 */
import type express from "express";

const HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Swaparang gateway</title>
<link rel="stylesheet" href="/chat.css">
</head>
<body>
<main>
  <header>
    <h1>Swaparang gateway</h1>
    <p class="lede">Names, emails, phone numbers and other private details are swapped for stand-ins before the AI service sees them. Replies come back with the real ones.</p>
  </header>

  <form id="connect" class="card" autocomplete="off">
    <label for="key">Your Swaparang key</label>
    <p class="hint">The <code>swp_</code> key the gateway printed when it started. Run <code>swaparang-gateway list</code> to see it again.</p>
    <div class="row">
      <input id="key" type="password" placeholder="swp_..." spellcheck="false" required>
      <button type="submit">Connect</button>
    </div>
    <p id="connect-msg" class="msg" role="status"></p>
  </form>

  <section id="chat" class="card" hidden>
    <div class="bar">
      <span id="who"></span>
      <label class="model">Model
        <select id="model"></select>
      </label>
      <button type="button" id="clear" class="quiet">New chat</button>
      <button type="button" id="forget" class="quiet">Disconnect</button>
    </div>
    <ol id="log" aria-live="polite"></ol>
    <form id="send">
      <label for="text" class="sr">Message</label>
      <textarea id="text" rows="3" placeholder="Type a message. Enter sends, Shift+Enter starts a new line."></textarea>
      <div class="row end">
        <span id="wait" class="msg" role="status"></span>
        <button type="submit" id="go">Send</button>
      </div>
    </form>
  </section>
</main>
<script src="/chat.js"></script>
</body>
</html>
`;

const CSS = `:root{--bg:#f6f7f9;--card:#fff;--ink:#1d2330;--soft:#5b6475;--line:#dde1e8;--accent:#2f5bd3;--accent-ink:#fff;--bad:#b42318;--ok:#067647;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
@media (prefers-color-scheme:dark){:root{--bg:#14171c;--card:#1c2027;--ink:#e6e9ef;--soft:#9aa3b2;--line:#2c323c;--accent:#7c9cff;--accent-ink:#0e1320;--bad:#ff8a80;--ok:#6ce9a6}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:760px;margin:0 auto;padding:32px 16px 48px}
h1{font-size:24px;line-height:1.2;margin:0 0 8px}
.lede{color:var(--soft);margin:0 0 24px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:20px;margin-bottom:16px}
label{font-weight:600}
.hint{color:var(--soft);font-size:14px;margin:4px 0 12px}
code{font-family:var(--mono);font-size:.92em}
.row{display:flex;gap:8px;align-items:center}
.row.end{justify-content:flex-end;margin-top:8px}
input,select,textarea{font:inherit;color:inherit;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:10px 12px}
input{flex:1;font-family:var(--mono);min-width:0}
textarea{width:100%;resize:vertical}
input:focus-visible,select:focus-visible,textarea:focus-visible,button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
button{font:inherit;font-weight:600;border:0;border-radius:8px;padding:10px 16px;background:var(--accent);color:var(--accent-ink);cursor:pointer;min-height:44px}
button:disabled{opacity:.55;cursor:default}
button.quiet{background:transparent;color:var(--soft);border:1px solid var(--line);font-weight:500;padding:6px 12px;min-height:36px}
.msg{color:var(--soft);font-size:14px;margin:8px 0 0;margin-right:auto}
.msg.bad{color:var(--bad)}
.bar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding-bottom:12px;border-bottom:1px solid var(--line)}
#who{font-weight:600;margin-right:auto}
.model{font-weight:500;color:var(--soft);font-size:14px;display:flex;gap:6px;align-items:center;min-width:0;max-width:100%}
.model select{padding:6px 8px;width:240px;max-width:100%;min-width:0;text-overflow:ellipsis}
#log{list-style:none;margin:0;padding:12px 0;display:flex;flex-direction:column;gap:12px}
#log:empty::before{content:"Try: Write a short note to Meera Iyer (meera.iyer@example.com) confirming Friday's call.";color:var(--soft);font-size:14px}
.turn{padding:12px 14px;border-radius:10px;white-space:pre-wrap;overflow-wrap:anywhere}
.turn.you{background:var(--bg);align-self:flex-end;max-width:85%}
.turn.ai{border:1px solid var(--line)}
.turn.err{border:1px solid var(--bad);color:var(--bad)}
.who{display:block;font-size:12px;font-weight:600;color:var(--soft);margin-bottom:4px}
details{margin-top:10px;font-size:14px;color:var(--soft)}
summary{cursor:pointer}
details pre{white-space:pre-wrap;overflow-wrap:anywhere;font-family:var(--mono);font-size:13px;background:var(--bg);border-radius:8px;padding:10px;margin:8px 0 0;color:var(--ink)}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
@media (prefers-reduced-motion:no-preference){button{transition:transform .1s ease}button:active:not(:disabled){transform:scale(.98)}}
`;

const JS = `"use strict";
(() => {
  const $ = (id) => document.getElementById(id);
  const STORE = "swaparang-gateway-key";
  let key = sessionStorage.getItem(STORE) || "";
  let provider = "";
  let history = [];

  const say = (el, text, bad) => { el.textContent = text; el.classList.toggle("bad", !!bad); };
  const authed = (extra) => Object.assign({ authorization: "Bearer " + key }, extra || {});
  const errorText = async (r) => {
    try { const j = await r.json(); return (j.error && j.error.message) || ("HTTP " + r.status); } catch { return "HTTP " + r.status; }
  };

  async function connect(k) {
    key = k.trim();
    say($("connect-msg"), "Checking...");
    const r = await fetch("/v1/models", { headers: authed() }).catch(() => null);
    if (!r) return say($("connect-msg"), "Couldn't reach the gateway. Is it still running?", true);
    if (!r.ok) {
      say($("connect-msg"), await errorText(r), true);
      sessionStorage.removeItem(STORE);
      return;
    }
    const j = await r.json();
    const ids = (j.data || []).map((m) => m.id);
    provider = (j.data && j.data[0] && j.data[0].owned_by) || "the AI service";
    sessionStorage.setItem(STORE, key);
    const sel = $("model");
    sel.textContent = "";
    for (const id of ["default"].concat(ids)) {
      const o = document.createElement("option");
      o.value = id;
      o.textContent = id === "default" ? "default (the one you picked)" : id;
      sel.appendChild(o);
    }
    $("who").textContent = "Connected to " + provider;
    $("connect").hidden = true;
    $("chat").hidden = false;
    $("text").focus();
  }

  function turn(cls, who, text) {
    const li = document.createElement("li");
    li.className = "turn " + cls;
    const w = document.createElement("span");
    w.className = "who";
    w.textContent = who;
    li.appendChild(w);
    li.appendChild(document.createTextNode(text));
    $("log").appendChild(li);
    li.scrollIntoView({ block: "nearest" });
    return li;
  }

  async function send(text) {
    history.push({ role: "user", content: text });
    turn("you", "You", text);
    $("text").value = "";
    $("go").disabled = true;
    const t0 = Date.now();
    const tick = setInterval(() => say($("wait"), "Waiting for " + provider + "... " + Math.round((Date.now() - t0) / 1000) + " s"), 1000);
    say($("wait"), "Waiting for " + provider + "...");
    try {
      const r = await fetch("/v1/chat/completions", {
        method: "POST",
        headers: authed({ "content-type": "application/json", "x-swaparang-show-sent": "1" }),
        body: JSON.stringify({ model: $("model").value, messages: history })
      });
      if (!r.ok) {
        history.pop();
        turn("err", "Not sent", await errorText(r));
        return;
      }
      const j = await r.json();
      const answer = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || "";
      history.push({ role: "assistant", content: answer });
      const li = turn("ai", provider, answer || "(no answer text)");
      if (j.swaparang) {
        const d = document.createElement("details");
        const s = document.createElement("summary");
        const n = j.swaparang.replaced || 0;
        s.textContent = "What " + provider + " saw (" + n + " value" + (n === 1 ? "" : "s") + " hidden, " + ((Date.now() - t0) / 1000).toFixed(1) + " s)";
        const pre = document.createElement("pre");
        pre.textContent = j.swaparang.sent;
        d.appendChild(s);
        d.appendChild(pre);
        li.appendChild(d);
      }
    } catch (e) {
      history.pop();
      turn("err", "Not sent", "Couldn't reach the gateway: " + e.message);
    } finally {
      clearInterval(tick);
      say($("wait"), "");
      $("go").disabled = false;
      $("text").focus();
    }
  }

  $("connect").addEventListener("submit", (e) => { e.preventDefault(); connect($("key").value); });
  $("send").addEventListener("submit", (e) => {
    e.preventDefault();
    const text = $("text").value.trim();
    if (text && !$("go").disabled) send(text);
  });
  $("text").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("send").requestSubmit(); }
  });
  $("clear").addEventListener("click", () => { history = []; $("log").textContent = ""; $("text").focus(); });
  $("forget").addEventListener("click", () => {
    sessionStorage.removeItem(STORE);
    key = ""; history = [];
    $("log").textContent = "";
    $("key").value = "";
    say($("connect-msg"), "");
    $("chat").hidden = true;
    $("connect").hidden = false;
    $("key").focus();
  });
  if (key) connect(key);
})();
`;

const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Serve the chat page at / (plus its script and styles) */
export function mountChatPage(app: express.Express) {
  const send = (type: string, body: string) => (_req: express.Request, res: express.Response) => {
    res.setHeader("content-security-policy", CSP);
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("cache-control", "no-cache");
    res.type(type).send(body);
  };
  app.get("/", send("html", HTML));
  app.get("/chat.js", send("application/javascript", JS));
  app.get("/chat.css", send("css", CSS));
}
