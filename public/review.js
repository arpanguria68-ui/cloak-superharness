// SPDX-License-Identifier: AGPL-3.0-only
// Review queue page (admins): words the decision model was unsure about in real traffic and misses
// people reported. Label each one (or ask the judge model), then export fine-tuning rows.
// Image lines the OCR may have misread show the line itself: type what it says (OCR fine-tuning data).
// Uses escapeHtml from app.js. API: /api/review* (src/server.ts, src/review-queue.ts).
(() => {
  const $ = (id) => document.getElementById(id);
  const KINDS = [
    ["PERSON", "Person"],
    ["ADDRESS", "Address"],
    ["ORG", "Their org"],
    ["ID", "ID / number"],
    ["CONTACT", "Contact"]
  ];
  let busy = false;

  document.addEventListener("swaparang:user", (e) => {
    const nav = $("navReview");
    if (nav) nav.hidden = e.detail?.role !== "admin";
  });

  const answer = (a) => (!a ? "" : a.personal ? `<span class="pill bad">personal · ${escapeHtml(a.kind || "")}</span>` : `<span class="pill ok">not personal</span>`);

  function marked(context, span) {
    const at = context.indexOf(span);
    if (at < 0) return escapeHtml(context);
    return `${escapeHtml(context.slice(0, at))}<mark>${escapeHtml(span)}</mark>${escapeHtml(context.slice(at + span.length))}`;
  }

  const WHY = { "low-score": "unsure reading", "two-readings": "read two ways", "no-label": "number without a label" };

  function ocrRow(i) {
    const o = i.ocr || {};
    const fixed = i.fix
      ? `<div class="review-label"><span class="pill ok">${i.fix.text === i.span ? "read right" : "corrected"}</span> <span class="cell-main">${escapeHtml(i.fix.text)}</span> <button class="btn small" data-clear="${i.id}">Undo</button></div>`
      : `<div class="review-fix"><input data-fixtext="${i.id}" value="${escapeHtml(o.alt && o.alt.length > i.span.length ? o.alt : i.span)}" aria-label="What the line says" />
         <button class="btn small primary" data-fix="${i.id}">Save</button>
         <button class="btn small" data-right="${i.id}" title="The OCR read it exactly">Read right</button></div>`;
    return `<tr><td><img class="review-crop" alt="Image line" src="data:image/png;base64,${o.crop || ""}" /></td>
      <td class="review-ctx">Read: <mark>${escapeHtml(i.span)}</mark>${o.alt ? `<div class="cell-sub">Also read: ${escapeHtml(o.alt)}</div>` : ""}</td>
      <td><span class="pill warn">image</span><div class="cell-sub">${escapeHtml(WHY[o.why] || o.why || "")}${typeof o.score === "number" ? ` · ${o.score.toFixed(2)}` : ""} · ${escapeHtml(o.engine || "")}</div></td>
      <td><span class="cell-sub">—</span></td><td>${fixed}</td><td><button class="btn small" data-del="${i.id}" title="Remove from the queue">✕</button></td></tr>`;
  }

  function modelCell(i) {
    if (i.source === "report") {
      const exp = i.expected ? (i.expected.personal ? `should hide (${escapeHtml(i.expected.kind || "?")})` : "should keep") : "reported";
      return `<span class="pill warn">report</span><div class="cell-sub">${exp}${i.reportedBy ? ` · ${escapeHtml(i.reportedBy)}` : ""}</div>`;
    }
    if (i.method === "error") return `<span class="pill warn">no answer</span><div class="cell-sub">hidden anyway</div>`;
    return `<div class="cell-main">${(i.pPersonal ?? 0).toFixed(3)}</div><div class="cell-sub">${i.modelLabel ? `hid as ${escapeHtml(i.modelLabel)}` : "kept"}</div>`;
  }

  function judgeCell(i) {
    if (!i.judge) return `<span class="cell-sub">—</span>`;
    return `${answer(i.judge)}<div class="cell-sub">${escapeHtml(i.judge.reason || "")}${i.judge.saw === "masked" ? " (saw shape only)" : ""}</div>`;
  }

  function labelCell(i) {
    const cur = i.label;
    const kindOpts = KINDS.map(([k, t]) => `<option value="${k}"${cur?.kind === k || (!cur && (i.judge?.kind || i.expected?.kind || i.modelLabel) === k) ? " selected" : ""}>${t}</option>`).join("");
    return `<div class="review-label">${cur ? `${answer(cur)} <button class="btn small" data-clear="${i.id}">Undo</button>` : ""}
      <div class="review-actions"${cur ? " hidden" : ""}>
        <select data-kind="${i.id}" aria-label="Kind">${kindOpts}</select>
        <button class="btn small danger" data-personal="${i.id}">Personal</button>
        <button class="btn small" data-notpersonal="${i.id}">Not personal</button>
        ${i.judge ? `<button class="btn small" data-agree="${i.id}">Agree with judge</button>` : ""}
      </div></div>`;
  }

  function render(data) {
    const sub = $("reviewSubtitle");
    const kpis = $("reviewKpis");
    const host = $("reviewItems");
    if (!data.enabled) {
      sub.textContent = "Off. Set SWAPARANG_REVIEW_CAPTURE=1 on the server to collect unsure words.";
      kpis.innerHTML = "";
      host.innerHTML = "";
      $("reviewJudgeBtn").disabled = true;
      return;
    }
    const c = data.counts;
    sub.textContent = `Words the decision model scored between ${data.band[0]} and ${data.band[1]}, or could not answer. Kept ${data.ttlDays} days.`;
    const tiles = [
      ["Open", c.open, "Waiting for an answer"],
      ["Judged by model", c.judged, data.judge ? `${data.judge.model}${data.judge.sees === "masked" ? ", sees word shapes only" : ""}` : "No judge model set up"],
      ["Labelled", c.labelled, "A person's answer: used first"],
      ["Training rows ready", c.judged + c.labelled - (c.imagesFixed || 0), "Words with an answer"],
      ["Image lines", c.images || 0, `${c.imagesFixed || 0} with their true text`]
    ];
    kpis.innerHTML = tiles
      .map(([l, v, s]) => `<div class="stat"><div class="stat-label">${escapeHtml(l)}</div><div class="stat-value">${Number(v).toLocaleString()}</div><div class="stat-sub">${escapeHtml(s)}</div></div>`)
      .join("");
    const jb = $("reviewJudgeBtn");
    jb.disabled = !data.judge || c.open === 0;
    jb.title = data.judge ? "" : "Set SWAPARANG_REVIEW_JUDGE_URL and SWAPARANG_REVIEW_JUDGE_MODEL on the server";
    if (!data.items.length) {
      host.innerHTML = `<div class="viz-empty">Nothing here yet. Unsure words show up as people use the gateway; you can also report a miss below.</div>`;
      return;
    }
    host.innerHTML = `<div class="table-wrap review-table"><table class="data-table"><thead><tr><th>Word</th><th>In context</th><th>Decision model</th><th>Judge model</th><th>Your answer</th><th></th></tr></thead><tbody>${data.items
      .map((i) =>
        i.source === "ocr"
          ? ocrRow(i)
          : `<tr><td class="cell-main">${escapeHtml(i.span)}</td><td class="review-ctx">${marked(i.context, i.span)}</td><td>${modelCell(i)}</td><td>${judgeCell(i)}</td><td>${labelCell(i)}</td><td><button class="btn small" data-del="${i.id}" title="Remove from the queue">✕</button></td></tr>`
      )
      .join("")}</tbody></table></div>`;
  }

  async function loadReview() {
    if (busy) return;
    busy = true;
    try {
      const f = $("reviewFilter").value;
      const res = await fetch(`/api/review${f ? `?status=${f}` : ""}`);
      if (res.ok) render(await res.json());
    } catch {
      // server unreachable: keep what is shown
    } finally {
      busy = false;
    }
  }
  window.loadReview = loadReview;

  async function send(method, url, body) {
    const res = await fetch(url, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  $("reviewItems")?.addEventListener("click", async (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    const d = b.dataset;
    try {
      if (d.personal) {
        const kind = document.querySelector(`select[data-kind="${d.personal}"]`).value;
        await send("PUT", `/api/review/${d.personal}/label`, { personal: true, kind });
      } else if (d.notpersonal) await send("PUT", `/api/review/${d.notpersonal}/label`, { personal: false });
      else if (d.agree) {
        const row = (await (await fetch("/api/review")).json()).items.find((i) => i.id === d.agree);
        if (row?.judge) await send("PUT", `/api/review/${d.agree}/label`, { personal: row.judge.personal, kind: row.judge.kind, note: "agreed with judge" });
      } else if (d.fix) await send("PUT", `/api/review/${d.fix}/fix`, { text: document.querySelector(`input[data-fixtext="${d.fix}"]`).value });
      else if (d.right) {
        const row = (await (await fetch("/api/review")).json()).items.find((i) => i.id === d.right);
        if (row) await send("PUT", `/api/review/${d.right}/fix`, { text: row.span });
      } else if (d.clear) await send("DELETE", `/api/review/${d.clear}/label`);
      else if (d.del) {
        if (!window.confirm("Remove this word from the queue?")) return;
        await send("DELETE", `/api/review/${d.del}`);
      } else return;
      loadReview();
    } catch (err) {
      window.alert(err.message);
    }
  });

  $("reviewRefreshBtn")?.addEventListener("click", loadReview);
  $("reviewFilter")?.addEventListener("change", loadReview);
  $("reviewJudgeBtn")?.addEventListener("click", async () => {
    const b = $("reviewJudgeBtn");
    b.disabled = true;
    const was = b.textContent;
    b.textContent = "Asking…";
    try {
      const r = await send("POST", "/api/review/judge", { limit: 10 });
      if (r.errors?.length) window.alert(`Judged ${r.judged}. Errors: ${r.errors.join("; ")}`);
    } catch (err) {
      window.alert(err.message);
    } finally {
      b.textContent = was;
      loadReview();
    }
  });

  $("reviewReportForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = $("reviewReportMsg");
    const kind = $("reviewReportExpect").value;
    try {
      await send("POST", "/api/review/report", {
        text: $("reviewReportText").value,
        span: $("reviewReportSpan").value,
        personal: kind !== "NONE",
        ...(kind !== "NONE" ? { kind } : {})
      });
      msg.textContent = "Added to the queue.";
      $("reviewReportSpan").value = "";
      loadReview();
    } catch (err) {
      msg.textContent = err.message;
    }
  });
})();
