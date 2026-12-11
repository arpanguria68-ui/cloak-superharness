// SPDX-License-Identifier: AGPL-3.0-only
// Guest mode: signed-out visitors try Cloak in a sandbox of their own, up to a budget in US dollars.
// Loaded before app.js: it asks /api/auth/me once (which opens the guest sandbox, after a Cloudflare
// Turnstile check when the server has one configured), makes every other
// /api call wait for that answer, keeps the budget meter current from each response, and asks the
// visitor to sign in when the budget is used up. The server enforces the budget; this only shows it.
(() => {
  const realFetch = window.fetch.bind(window);
  const $ = (id) => document.getElementById(id);
  const GUEST = (window.GUEST = { on: false, usage: null, prices: null });
  const money = (v) => `$${Number(v || 0).toFixed(2)}`;

  // the one sign-in check of this page load; app.js reads it instead of asking again
  window.AUTH_ME = realFetch("/api/auth/me", { cache: "no-store" })
    .then((r) => r.json())
    .catch(() => ({}))
    .then(async (me) => {
      // Turnstile on: pass Cloudflare's human check, then start the sandbox
      if (!me.user && !me.guest && me.guestStart && me.guestStart.turnstileSiteKey) {
        const guest = await startWithTurnstile(me.guestStart.turnstileSiteKey).catch(() => null);
        if (guest) me.guest = guest;
      }
      if (!me.user && me.guest) GUEST.on = true;
      return me;
    });

  // Load Turnstile, get a token (usually without the visitor doing anything), trade it for a sandbox.
  // Resolves to the guest usage, or null if the check fails (the page then asks the visitor to sign in).
  function startWithTurnstile(siteKey) {
    return new Promise((resolve) => {
      const box = document.createElement("div");
      box.className = "turnstile-box";
      box.setAttribute("role", "dialog");
      box.setAttribute("aria-label", "Quick check before your guest session");
      const done = (v) => {
        box.remove();
        resolve(v);
      };
      const script = document.createElement("script");
      script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      script.async = true;
      script.onerror = () => done(null);
      script.onload = () => {
        document.body.appendChild(box);
        window.turnstile.render(box, {
          sitekey: siteKey,
          action: "guest-start",
          appearance: "interaction-only",
          callback: async (token) => {
            try {
              const r = await realFetch("/api/guest/start", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) });
              const j = await r.json();
              done(r.ok && j.guest ? j.guest : null);
            } catch {
              done(null);
            }
          },
          "error-callback": () => done(null),
          "expired-callback": () => done(null)
        });
      };
      document.head.appendChild(script);
    });
  }
  // pages a guest doesn't have (traffic, overview, users, review, metrics): answered here, not asked
  const ADMIN_ONLY = /^\/api\/(gateway|users|review|metrics|me\/usage)(\/|\?|$)/;

  window.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.pathname : input.url;
    const api = url.startsWith("/api/") && !url.startsWith("/api/auth/");
    if (api) await window.AUTH_ME;
    if (api && GUEST.on && ADMIN_ONLY.test(url)) return new Response(JSON.stringify({ error: "Sign in to see this." }), { status: 401, headers: { "content-type": "application/json" } });
    const res = await realFetch(input, init);
    if (api && GUEST.on) {
      try {
        const data = await res.clone().json();
        if (data && data.guest) update(data.guest);
        if (res.status === 402 || (data && data.signIn && res.status !== 401)) askToSignIn(data && data.error);
      } catch {
        // not JSON (a download): nothing to read
      }
    }
    return res;
  };

  function update(u) {
    GUEST.usage = { ...(GUEST.usage || {}), ...u };
    const left = Number(GUEST.usage.leftUsd ?? 0);
    const budget = Number(GUEST.usage.budgetUsd ?? 15);
    const chip = $("guestBudget");
    if (chip) {
      chip.textContent = `${money(left)} of ${money(budget)} left`;
      chip.classList.toggle("low", left > 0 && left < budget * 0.2);
      chip.classList.toggle("out", left <= 0);
    }
    if ($("guideBudget")) $("guideBudget").textContent = money(left);
    if ($("setBudgetLine")) $("setBudgetLine").textContent = `${money(left)} left`;
    if ($("setBudgetSub")) $("setBudgetSub").textContent = `of ${money(budget)} · ${money(GUEST.usage.spentUsd)} used in ${GUEST.usage.actions || 0} actions`;
    if ($("setBudgetBar")) $("setBudgetBar").style.width = `${Math.max(0, Math.min(100, (left / budget) * 100))}%`;
    if (left <= 0) askToSignIn();
  }

  function askToSignIn(message) {
    if (typeof window.showAuth !== "function") return;
    const out = !GUEST.usage || Number(GUEST.usage.leftUsd) <= 0;
    window.showAuth(
      "login",
      message || (out ? `You've used your ${money(GUEST.usage?.budgetUsd ?? 15)} guest budget. Sign in to keep going.` : "Sign in to use your own account.")
    );
    const back = $("authGuestBack");
    if (back) back.hidden = out;
  }

  function renderPrices(p) {
    const body = $("guidePrices");
    if (!body || !p) return;
    const rows = [
      ["A chat on the server's local model", money(p.localChatUsd)],
      ["A chat on your own AI service", `${money(p.inputPerMUsd)} / ${money(p.outputPerMUsd)} per million tokens in / out`],
      ["Uploading a file", money(p.uploadUsd)],
      ["Reading an image (OCR)", money(p.ocrUsd)],
      ["A test (guardrails, hidden words, a document's text)", money(p.testUsd)]
    ];
    body.innerHTML = rows.map(([a, b]) => `<tr><td>${a}</td><td>${b}</td></tr>`).join("");
  }

  function markTheme() {
    const now = document.documentElement.dataset.theme || "system";
    document.querySelectorAll("[data-theme-pick]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.themePick === now)));
  }

  // switch the page to guest mode (called by app.js when /api/auth/me has a guest and no user)
  window.enterGuestMode = (me) => {
    GUEST.on = true;
    GUEST.prices = me.guest.prices;
    document.body.classList.add("guest");
    document.querySelectorAll(".not-guest").forEach((el) => (el.hidden = true));
    document.querySelectorAll(".guest-only").forEach((el) => (el.hidden = false));
    $("guestBudget").hidden = false;
    $("guestSignIn").hidden = false;
    $("clearVaultBtn").hidden = false;
    // the mock model is for offline tests; guests use the server's local model or their own service
    const sel = $("providerSelect");
    sel?.querySelector('option[value="mock"]')?.remove();
    if (sel && sel.value === "mock") sel.value = "lmstudio";
    const base = $("baseUrlInput");
    if (base) base.placeholder = "Your service's https address (not needed for the local model)";
    // guardrails: a guest's rules are their own sandbox's, with no separate personal layer
    const sections = [...document.querySelectorAll('.view[data-view="guardrails"] h3.guard-section')];
    if (sections[0]) sections[0].textContent = "Your rules (this sandbox only)";
    if (sections[1]) {
      sections[1].hidden = true;
      sections[1].nextElementSibling.hidden = true;
      $("guardMineList").hidden = true;
    }
    $("grTarget")?.querySelector('option[value="mine"]')?.remove();
    renderPrices(GUEST.prices);
    update(me.guest);
    markTheme();
    document.dispatchEvent(new CustomEvent("cloak:user", { detail: null }));
  };

  $("guestSignIn")?.addEventListener("click", () => askToSignIn("Sign in with your account. Ask the service's admin if you don't have one."));
  $("authGuestBack")?.addEventListener("click", () => {
    $("authOverlay").hidden = true;
  });

  // Settings
  const status = (t) => {
    if ($("setStatus")) $("setStatus").textContent = t;
  };
  $("setClearVault")?.addEventListener("click", async () => {
    const res = await fetch("/api/vault/clear", { method: "POST" });
    status(res.ok ? "Your stand-ins are cleared." : "Couldn't clear them. Try again.");
    if (typeof window.refreshHealth === "function") window.refreshHealth();
  });
  $("setReset")?.addEventListener("click", async () => {
    if (!confirm("Reset your sandbox? Your stand-ins, guardrails, hidden words and document settings go back to the start.")) return;
    const res = await fetch("/api/guest/reset", { method: "POST" });
    if (!res.ok) return status("Couldn't reset it. Try again.");
    status("Your sandbox is back to the start.");
    for (const fn of ["loadGuardrails", "loadWords", "refreshHealth"]) if (typeof window[fn] === "function") window[fn]();
  });
  document.querySelectorAll("[data-theme-pick]").forEach((b) =>
    b.addEventListener("click", () => {
      const next = b.dataset.themePick;
      if (next === "system") delete document.documentElement.dataset.theme;
      else document.documentElement.dataset.theme = next;
      try {
        localStorage.setItem("cloak-theme", next);
      } catch {
        // storage blocked: this page only
      }
      markTheme();
    })
  );
})();
