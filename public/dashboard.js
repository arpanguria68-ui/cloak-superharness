// SPDX-License-Identifier: AGPL-3.0-only
// Dashboard shell: sidebar navigation, colour theme, and the Overview page (KPI row, daily trend,
// per-key and per-user tables) fed by /api/gateway/overview. Counts only: no text, keys or values.
// Uses svgEl, niceTicks, fmtTick, fmtMs, barPath, showTooltip, hideTooltip, renderLegend,
// statusChip and escapeHtml from app.js.
(() => {
  const $ = (id) => document.getElementById(id);
  const views = [...document.querySelectorAll(".view")];
  const names = views.map((v) => v.dataset.view);

  // ---------- navigation ----------
  function show(name) {
    // guests start at the Guidebook; everyone else at the Overview
    const home = document.body.classList.contains("guest") ? "guide" : "overview";
    if (!names.includes(name)) name = home;
    const nav = document.querySelector(`.nav-item[data-view="${name}"]`);
    if (nav?.hidden) name = home;
    for (const v of views) v.hidden = v.dataset.view !== name;
    document.querySelectorAll(".nav-item").forEach((a) => {
      const on = a.dataset.view === name;
      a.classList.toggle("active", on);
      if (on) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    });
    const view = views.find((v) => v.dataset.view === name);
    $("viewTitle").textContent = view.dataset.title;
    $("viewSub").textContent = view.dataset.sub || "";
    document.body.classList.remove("nav-open");
    $("navToggle").setAttribute("aria-expanded", "false");
    // charts measure their host: redraw now that this view is visible
    window.dispatchEvent(new Event("resize"));
    if (name === "overview") loadOverview();
    if (name === "traffic" && typeof loadTraffic === "function") loadTraffic();
    if (name === "review" && typeof window.loadReview === "function") window.loadReview();
  }
  const initial = () => {
    const h = location.hash.slice(1);
    if (h) return h;
    if (document.body.classList.contains("guest")) return "guide";
    return /^\/v[123]\/?$/.test(location.pathname) ? "playground" : "overview";
  };
  window.addEventListener("hashchange", () => show(location.hash.slice(1)));
  $("navToggle").addEventListener("click", () => {
    const open = document.body.classList.toggle("nav-open");
    $("navToggle").setAttribute("aria-expanded", String(open));
  });

  // ---------- theme: system -> light -> dark ----------
  const THEMES = ["system", "light", "dark"];
  const themeNow = () => document.documentElement.dataset.theme || "system";
  const labelTheme = () => {
    const t = themeNow();
    $("themeBtn").title = `Theme: ${t}`;
    $("themeBtn").setAttribute("aria-label", `Colour theme: ${t}. Click to change.`);
  };
  $("themeBtn").addEventListener("click", () => {
    const next = THEMES[(THEMES.indexOf(themeNow()) + 1) % THEMES.length];
    if (next === "system") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem("swaparang-theme", next);
    } catch {
      // storage blocked: the choice lasts for this page only
    }
    labelTheme();
  });
  labelTheme();

  // ---------- overview ----------
  const OV = { scope: "all", data: null, busy: false, timer: null };
  const n = (v) => Number(v || 0).toLocaleString();
  const SERIES = [
    { key: "ok", label: "Worked", color: "var(--series-1)" },
    { key: "blocked", label: "Blocked by a guardrail", color: "var(--status-warning)" },
    { key: "failed", label: "Failed", color: "var(--status-critical)" }
  ];

  function tile(label, value, sub, extra = "") {
    return `<div class="kpi"><div class="kpi-top"><span class="stat-label">${escapeHtml(label)}</span>${extra}</div><div class="kpi-num">${value}</div><div class="stat-sub">${sub}</div></div>`;
  }

  function renderKpis(d) {
    const w = d.week;
    const failedWeek = w.errors + w.refused;
    const errRate = w.calls ? failedWeek / w.calls : 0;
    const health = !w.calls ? "" : errRate === 0 ? statusChip("good", "Healthy") : errRate < 0.05 ? statusChip("warning", "Watch") : statusChip("critical", "Check");
    const tiles = [
      tile("Requests today", n(d.today.calls), `${n(w.calls)} in 7 days · ${n(d.month.calls)} this month`),
      tile("Values cloaked", n(d.today.values), `${n(w.values)} in 7 days · ${n(d.month.values)} this month`),
      tile("Guardrail blocks", n(w.blocked), `last 7 days · ${n(d.today.blocked)} today`),
      tile(
        "Errors",
        n(failedWeek),
        `${w.calls ? `${(errRate * 100).toFixed(errRate && errRate < 0.1 ? 1 : 0)}% of 7-day calls` : "no calls in 7 days"} · ${n(w.unavailable)} unavailable (503)${w.refused ? ` · ${n(w.refused)} bad key` : ""}`,
        health
      ),
      tile("Median latency", escapeHtml(fmtMs(d.latency.medianMs)), d.latency.sample ? `p95 ${escapeHtml(fmtMs(d.latency.p95Ms))} · Swaparang's own share ${escapeHtml(fmtMs(d.latency.cloakMedianMs))}` : "no successful calls in 7 days"),
      tile("Active keys", `${n(d.keys.activeWeek)}<span class="kpi-of"> / ${n(d.keys.total)}</span>`, "used in the last 7 days / all keys")
    ];
    $("ovKpis").innerHTML = tiles.join("");
  }

  function renderTrend(d) {
    const host = $("ovTrend");
    renderLegend($("ovTrendLegend"), SERIES);
    host.innerHTML = "";
    const rows = d.daily.map((r) => ({ ...r, failed: r.errors + r.refused }));
    const W = Math.max(300, host.clientWidth || 640);
    const H = 200;
    const m = { top: 10, right: 6, bottom: 24, left: 40 };
    const iw = W - m.left - m.right;
    const ih = H - m.top - m.bottom;
    const ticks = niceTicks(Math.max(4, ...rows.map((r) => r.calls)));
    const yMax = ticks[ticks.length - 1] || 1;
    const y = (v) => m.top + ih - (v / yMax) * ih;
    const band = iw / rows.length;
    const barW = Math.min(28, Math.max(6, band * 0.6));
    const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, height: H, role: "img", "aria-label": "Gateway requests per day" });
    for (const t of ticks) {
      svg.appendChild(svgEl("line", { x1: m.left, x2: W - m.right, y1: y(t), y2: y(t), stroke: t === 0 ? "var(--viz-axis)" : "var(--viz-grid)", "stroke-width": 1 }));
      svg.appendChild(svgEl("text", { x: m.left - 6, y: y(t) + 3.5, "text-anchor": "end", "font-size": 10, fill: "var(--muted)" }, fmtTick(t)));
    }
    const every = Math.ceil(rows.length / Math.max(1, Math.floor(iw / 56)));
    rows.forEach((r, i) => {
      const x = m.left + band * i + (band - barW) / 2;
      const g = svgEl("g");
      const hover = svgEl("rect", { x: m.left + band * i, y: m.top, width: band, height: ih, class: "hover-band", rx: 3 });
      g.appendChild(hover);
      const segs = SERIES.map((s) => ({ ...s, v: r[s.key] })).filter((s) => s.v > 0);
      let acc = 0;
      segs.forEach((s, k) => {
        const top = k === segs.length - 1;
        const y0 = y(acc);
        const y1 = y(acc + s.v);
        acc += s.v;
        const h = y0 - y1 - (top ? 0 : 1.5);
        if (h > 0.5) g.appendChild(svgEl("path", { d: barPath(x, y1 + (top ? 0 : 1.5), barW, h, top, "up"), fill: s.color }));
      });
      const date = new Date(`${r.day}T00:00:00`);
      const label = date.toLocaleDateString([], { month: "short", day: "numeric" });
      if (i % every === 0 || i === rows.length - 1) {
        svg.appendChild(svgEl("text", { x: m.left + band * i + band / 2, y: H - 6, "text-anchor": "middle", "font-size": 10, fill: i === rows.length - 1 ? "var(--text)" : "var(--muted)" }, i === rows.length - 1 ? "Today" : label));
      }
      const hit = svgEl("rect", { x: m.left + band * i, y: m.top, width: band, height: ih + m.bottom - 4, class: "hit" });
      hit.addEventListener("mousemove", (e) => {
        hover.classList.add("on");
        showTooltip(e, date.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" }), [
          { label: "Requests", value: n(r.calls) },
          ...SERIES.map((s) => ({ label: s.label, value: n(r[s.key]), color: s.color })),
          { label: "Service unavailable (503)", value: n(r.unavailable) },
          { label: "Values cloaked", value: n(r.values) }
        ]);
      });
      hit.addEventListener("mouseleave", () => {
        hover.classList.remove("on");
        hideTooltip();
      });
      g.appendChild(hit);
      svg.appendChild(g);
    });
    host.appendChild(svg);
    if (!rows.some((r) => r.calls)) {
      const empty = document.createElement("div");
      empty.className = "viz-overlay";
      empty.textContent = "No requests yet. Create a key under Keys & connections and point an app at the gateway.";
      host.appendChild(empty);
    }
  }

  const ago = (iso) => {
    if (!iso) return "never";
    const s = (Date.now() - Date.parse(iso)) / 1000;
    if (s < 60) return "just now";
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
    return `${Math.floor(s / 86400)} d ago`;
  };
  function share(v, max) {
    const pct = max ? Math.round((v / max) * 100) : 0;
    return `<span class="share"><i style="width:${pct}%"></i></span>`;
  }

  function renderTables(d) {
    const showOwner = d.scope === "everyone";
    const maxK = Math.max(1, ...d.byKey.map((k) => k.week));
    $("ovByKey").innerHTML = d.byKey.length
      ? `<div class="table-scroll"><table class="data-table compact"><thead><tr><th>Key</th>${showOwner ? "<th>User</th>" : ""}<th class="num">7 days</th><th></th><th class="num">Failed</th><th class="num">Cloaked</th><th class="num">Month</th><th>Last used</th></tr></thead><tbody>${d.byKey
          .map(
            (k) =>
              `<tr><td><div class="cell-main">${escapeHtml(k.name)}</div><div class="cell-sub"><code>${escapeHtml(k.prefix)}…</code></div></td>${showOwner ? `<td>${escapeHtml(k.owner)}</td>` : ""}<td class="num">${n(k.week)}</td><td class="share-cell">${share(k.week, maxK)}</td><td class="num${k.failed ? " bad-num" : ""}">${n(k.failed)}</td><td class="num">${n(k.values)}</td><td class="num">${n(k.month)}</td><td class="cell-sub">${escapeHtml(ago(k.lastUsedAt))}</td></tr>`
          )
          .join("")}</tbody></table></div>`
      : `<div class="viz-empty">No keys yet. Create one under <a href="#gateway">Keys &amp; connections</a>.</div>`;
    $("ovByOwnerCard").hidden = !d.byOwner;
    if (d.byOwner) {
      const maxO = Math.max(1, ...d.byOwner.map((o) => o.week));
      $("ovByOwner").innerHTML = d.byOwner.length
        ? `<div class="table-scroll"><table class="data-table compact"><thead><tr><th>User</th><th class="num">Keys</th><th class="num">7 days</th><th></th><th class="num">Failed</th><th class="num">Cloaked</th></tr></thead><tbody>${d.byOwner
            .map((o) => `<tr><td>${escapeHtml(o.owner)}</td><td class="num">${n(o.keys)}</td><td class="num">${n(o.week)}</td><td class="share-cell">${share(o.week, maxO)}</td><td class="num${o.failed ? " bad-num" : ""}">${n(o.failed)}</td><td class="num">${n(o.values)}</td></tr>`)
            .join("")}</tbody></table></div>`
        : `<div class="viz-empty">No users with keys yet.</div>`;
    }
  }

  function render(d) {
    OV.data = d;
    renderKpis(d);
    renderTrend(d);
    renderTables(d);
    const since = new Date(d.since);
    $("ovSince").textContent = `Live counts since the server started ${since.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}`;
  }

  async function loadOverview() {
    if (OV.busy) return;
    OV.busy = true;
    try {
      const tz = -new Date().getTimezoneOffset();
      const res = await fetch(`/api/gateway/overview?days=14&tz=${tz}&all=${OV.scope === "all" ? 1 : 0}`);
      if (!res.ok) return;
      const d = await res.json();
      $("ovScope").hidden = !(d.scope === "everyone" || OV.scope === "mine");
      render(d);
    } catch {
      // server unreachable: keep what is shown
    } finally {
      OV.busy = false;
    }
  }

  $("ovScope").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-scope]");
    if (!b) return;
    OV.scope = b.dataset.scope;
    $("ovScope").querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    loadOverview();
  });
  $("ovRefreshBtn").addEventListener("click", loadOverview);
  let resizeT = null;
  window.addEventListener("resize", () => {
    clearTimeout(resizeT);
    resizeT = setTimeout(() => OV.data && !$("ovTrend").closest(".view").hidden && renderTrend(OV.data), 150);
  });
  OV.timer = setInterval(() => {
    if (document.visibilityState === "visible" && !$("ovKpis").closest(".view").hidden) loadOverview();
  }, 10000);
  document.addEventListener("swaparang:user", () => {
    show(location.hash.slice(1) || initial());
  });

  show(initial());
})();
