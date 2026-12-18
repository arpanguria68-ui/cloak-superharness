// SPDX-License-Identifier: AGPL-3.0-only
// Session expired or not signed in: any 401 from the API brings up the sign-in screen
const rawFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const res = await rawFetch(input, init);
  const url = typeof input === "string" ? input : input?.url || "";
  if (res.status === 401 && AUTH?.user && url.startsWith("/api/") && !url.startsWith("/api/auth/")) showAuth("login", "Your session ended. Sign in again.");
  return res;
};

const pathVariant = window.location.pathname.replace("/", "");
let activeVariant = ["v1", "v2", "v3"].includes(pathVariant) ? pathVariant : "v1";

const rawDataInput = document.getElementById("rawDataInput");
const secondaryDataInput = document.getElementById("secondaryDataInput");
const fileInput = document.getElementById("fileInput");
const providerSelect = document.getElementById("providerSelect");
const modelInput = document.getElementById("modelInput");
const baseUrlInput = document.getElementById("baseUrlInput");
const apiKeyInput = document.getElementById("apiKeyInput");
const embedModelInput = document.getElementById("embedModelInput");
const maxTokensInput = document.getElementById("maxTokensInput");
const uploadStatusLabel = document.getElementById("uploadStatusLabel");
const queryInput = document.getElementById("queryInput");
const langsmithEnabledInput = document.getElementById("langsmithEnabledInput");
const langsmithProjectInput = document.getElementById("langsmithProjectInput");
const langsmithKeyInput = document.getElementById("langsmithKeyInput");
const langsmithEndpointInput = document.getElementById("langsmithEndpointInput");
const langfuseEnabledInput = document.getElementById("langfuseEnabledInput");
const langfusePublicKeyInput = document.getElementById("langfusePublicKeyInput");
const langfuseSecretKeyInput = document.getElementById("langfuseSecretKeyInput");
const langfuseBaseUrlInput = document.getElementById("langfuseBaseUrlInput");
const roundtripStatusLabel = document.getElementById("roundtripStatusLabel");
const observabilityBox = document.getElementById("observabilityBox");

const batchSizeSelect = document.getElementById("batchSizeSelect");
const batchProgressWrap = document.getElementById("batchProgressWrap");
const batchProgressText = document.getElementById("batchProgressText");
const batchProgressBar = document.getElementById("batchProgressBar");

let uploadedTables = null;
let uploadedDatasetId = null;
let detectedLmModels = [];
let lastRoundtripPayloads = null; // Array<{ sheetName, payload }>
let lastRoundtripReport = null;
let lastBatchJobId = null;
let lsInitializedFromHealth = false;
let lfInitializedFromHealth = false;

function escapeHtml(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderVisualProof(data) {
  const s = data?.sheets?.[0];
  if (!s) return;
  renderFidelityChart(s);

  const kpiPayloadHmac = document.getElementById("kpiPayloadHmac");
  const kpiPayloadSub = document.getElementById("kpiPayloadSub");
  const kpiSourceMatch = document.getElementById("kpiSourceMatch");
  const kpiSourceSub = document.getElementById("kpiSourceSub");
  const kpiFidelity = document.getElementById("kpiFidelity");
  const kpiSpeedSub = document.getElementById("kpiSpeedSub");

  if (kpiPayloadHmac) {
    kpiPayloadHmac.textContent = s.integrityOk ? "VERIFIED" : "FAILED";
    kpiPayloadHmac.style.color = s.integrityOk ? "var(--good-ink)" : "var(--bad-ink)";
  }
  if (kpiPayloadSub) {
    kpiPayloadSub.textContent = `HMAC: ${(s.integrity || "").slice(0, 16)}... (epoch ${(s.vaultEpoch || "").slice(0, 8)})`;
  }
  if (kpiSourceMatch) {
    const matched = s.sourceIntegrityMatch === true;
    kpiSourceMatch.textContent = matched ? "100% CRYPTO MATCH" : s.sourceIntegrityMatch === false ? "MISMATCH" : "N/A";
    kpiSourceMatch.style.color = matched ? "var(--good-ink)" : "var(--warn-ink)";
  }
  if (kpiSourceSub) {
    kpiSourceSub.textContent = `Before=${(s.sourceDigestBefore || "").slice(0, 10)}.. After=${(s.sourceDigestAfter || "").slice(0, 10)}..`;
  }
  if (kpiFidelity) {
    kpiFidelity.textContent = `${s.exactMatchCells} exact | ${s.oneWayCells} 1-way | ${s.mismatchedCells} diff`;
    kpiFidelity.style.color = s.mismatchedCells === 0 ? "var(--good-ink)" : "var(--warn-ink)";
  }
  if (kpiSpeedSub) {
    kpiSpeedSub.textContent = `${s.rowCount} rows | encode ${s.encodeMs}ms | decode ${s.decodeMs}ms`;
  }

  const colBody = document.getElementById("columnBreakdownBody");
  if (colBody && Array.isArray(s.perColumnStats)) {
    colBody.innerHTML = s.perColumnStats
      .map((c) => {
        const pillClass = c.mismatchedCells > 0 ? "bad" : c.cloakedCells > 0 ? "ok" : "muted";
        return `<tr>
          <td>${escapeHtml(c.name)}</td>
          <td><span class="pill ${pillClass}">${escapeHtml(c.concept)}</span></td>
          <td>${escapeHtml(c.method)}</td>
          <td>${escapeHtml(c.confidence)}</td>
          <td>${escapeHtml(c.handling)}</td>
          <td>${c.cloakedCells}</td>
          <td>${c.exactMatchCells}</td>
          <td>${c.oneWayCells}</td>
          <td>${c.mismatchedCells}</td>
        </tr>`;
      })
      .join("");
  }

  const diffBody = document.getElementById("visualDiffBody");
  const changedOnly = Boolean(document.getElementById("changedOnlyToggle")?.checked);
  if (diffBody && Array.isArray(s.sampleDiffs)) {
    const handlingByCol = new Map((s.perColumnStats || []).map((c) => [c.name, c.handling]));
    const rowsHtml = [];
    for (const sample of s.sampleDiffs) {
      const cols = Object.keys(sample.original || {});
      for (const col of cols) {
        const orig = sample.original[col];
        const clk = sample.cloaked?.[col];
        const dec = sample.decoded?.[col];
        const origStr = orig === null || orig === undefined ? "" : String(orig);
        const clkStr = clk === null || clk === undefined ? "" : String(clk);
        const decStr = dec === null || dec === undefined ? "" : String(dec);
        const changed = origStr !== clkStr;
        if (changedOnly && !changed) continue;

        const handling = handlingByCol.get(col);
        let status = "UNCHANGED";
        let pill = "muted";
        if (handling === "generalise" || handling === "suppress" || clkStr.includes("[SUPPRESSED]") || clkStr.startsWith("[GENERALISED")) {
          status = "ONE-WAY";
          pill = "warn";
        } else if (origStr.trim() === decStr.trim()) {
          status = changed ? "CLOAKED + MATCHED" : "PASSTHROUGH";
          pill = changed ? "ok" : "muted";
        } else {
          status = "MISMATCH";
          pill = "bad";
        }

        rowsHtml.push(`<tr>
          <td>R${sample.rowIndex + 1}</td>
          <td>${escapeHtml(col)}</td>
          <td>${escapeHtml(origStr)}</td>
          <td>${escapeHtml(clkStr)}</td>
          <td>${escapeHtml(decStr)}</td>
          <td><span class="pill ${pill}">${status}</span></td>
        </tr>`);
      }
    }
    diffBody.innerHTML =
      rowsHtml.length > 0
        ? rowsHtml.join("")
        : `<tr><td colspan="6" style="color:var(--muted);">No changed cells in preview rows (uncheck "Show cloaked/changed cells only" to inspect all cells).</td></tr>`;
  }
}

function getLangSmithPayload() {
  return {
    enabled: Boolean(langsmithEnabledInput?.checked),
    project: langsmithProjectInput?.value?.trim() || "swaparang",
    apiKey: langsmithKeyInput?.value?.trim() || undefined,
    endpoint: langsmithEndpointInput?.value?.trim() || undefined
  };
}

function getLangfusePayload() {
  return {
    enabled: Boolean(langfuseEnabledInput?.checked),
    publicKey: langfusePublicKeyInput?.value?.trim() || undefined,
    secretKey: langfuseSecretKeyInput?.value?.trim() || undefined,
    baseUrl: langfuseBaseUrlInput?.value?.trim() || undefined
  };
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

const INVENTORY_MEDICAL_SAMPLE = [
  "SKU,SupplierName,VendorCost,StockLevel,PatientName,HealthId,Diagnosis,AdmissionDate,Notes",
  "MED-901,MedCore Distributors,4250,340,Aarav Sharma,ABHA-4411-9021,Type-2 Diabetes,2026-04-10,Follow-up with Aarav Sharma via +919876543210",
  "MED-902,Apex Pharma Supply,11800,120,Priya Nair,ABHA-8812-3304,Hypertension,2026-05-14,Supplier invoice routed to priya.nair@fintechlabs.io",
  "MED-903,Vertex Biotech,890,980,Rohan Verma,ABHA-2290-1144,Asthma,2026-06-02,Stock reserve audit for Northstar warehouse"
].join("\n");

function setActiveTab(v) {
  activeVariant = v;
  document.querySelectorAll(".tab").forEach((b) => {
    b.classList.toggle("active", b.dataset.variant === v);
  });
  document.getElementById("activeVariantLabel").textContent = v.toUpperCase();
  // keep the dashboard at / until a variant is picked; /v1, /v2 and /v3 links still work
  if (/^\/v[123]\/?$/.test(window.location.pathname) && window.location.pathname !== `/${v}`) {
    window.history.replaceState({}, "", `/${v}${window.location.hash}`);
  }
}

document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    if (!/^\/v[123]\/?$/.test(window.location.pathname)) window.history.replaceState({}, "", `/${btn.dataset.variant}${window.location.hash}`);
    setActiveTab(btn.dataset.variant);
  });
});

// Until the user picks a provider, the Playground starts on the local models when they are reachable
let providerChosenByUser = false;
let providerAutoSwitching = false;
let playgroundModel = null;
let mockRemovedWhileSelected = false;
providerSelect.addEventListener("input", () => {
  if (!providerAutoSwitching) providerChosenByUser = true;
});
providerSelect.addEventListener("change", () => {
  if (!providerAutoSwitching) providerChosenByUser = true;
  const p = providerSelect.value;
  if (p === "mock") {
    modelInput.value = "swaparang-echo-sim-v1";
    baseUrlInput.value = "";
  } else if (p === "lmstudio") {
    const chatModels = detectedLmModels.filter((m) => !/embed/i.test(m));
    const embedModels = detectedLmModels.filter((m) => /embed/i.test(m));
    modelInput.value = (playgroundModel && chatModels.includes(playgroundModel) ? playgroundModel : chatModels[0]) || "local-model";
    if (!embedModelInput.value && embedModels[0]) {
      embedModelInput.value = embedModels[0];
    }
    baseUrlInput.value = "";
  } else if (p === "openai") {
    modelInput.value = "gpt-4o-mini";
    baseUrlInput.value = "https://api.openai.com/v1";
  } else if (p === "anthropic") {
    modelInput.value = "claude-3-5-haiku-latest";
    baseUrlInput.value = "https://api.anthropic.com";
  }
});

// Take the mock model out of the list. If it was selected, the local provider takes its place and its
// model name is cleared; the server's playground model is filled in as soon as it is known.
function removeMockProvider() {
  const mockOption = providerSelect.querySelector('option[value="mock"]');
  if (!mockOption) return;
  const wasMock = providerSelect.value === "mock";
  mockOption.remove(); // the browser moves the selection without firing "change"
  if (!wasMock) return;
  mockRemovedWhileSelected = true;
  providerSelect.value = "lmstudio";
  if (modelInput.value === "swaparang-echo-sim-v1") modelInput.value = "";
  selectPlaygroundModel();
}

// Start on the server's playground model, unless the user already picked a provider
function selectPlaygroundModel() {
  if (providerChosenByUser || !playgroundModel || !(providerSelect.value === "mock" || mockRemovedWhileSelected)) return;
  mockRemovedWhileSelected = false;
  providerAutoSwitching = true;
  providerSelect.value = "lmstudio";
  providerSelect.dispatchEvent(new Event("change"));
  providerAutoSwitching = false;
}

async function refreshHealth() {
  try {
    const res = await fetch("/api/health");
    const data = await res.json();
    document.getElementById("vaultBadge").textContent = `Vault: ${data.vaultSize} keys (epoch ${data.vaultEpoch.slice(0, 6)})`;
    const lmBadge = document.getElementById("lmBadge");
    // Servers with the mock model turned off never offer it, so every answer comes from a real model
    if (data.mockAllowed === false) removeMockProvider();
    if (data.lmStudio?.reachable) {
      detectedLmModels = Array.isArray(data.lmStudio.models) ? data.lmStudio.models : [];
      const lmList = document.getElementById("lmModelsList");
      const lmEmbedList = document.getElementById("lmEmbedModelsList");
      if (lmList) {
        lmList.innerHTML = "";
        for (const m of detectedLmModels.filter((id) => !/embed/i.test(id))) {
          const opt = document.createElement("option");
          opt.value = m;
          lmList.appendChild(opt);
        }
      }
      if (lmEmbedList) {
        lmEmbedList.innerHTML = "";
        for (const m of detectedLmModels.filter((id) => /embed/i.test(id))) {
          const opt = document.createElement("option");
          opt.value = m;
          lmEmbedList.appendChild(opt);
        }
      }
      lmBadge.textContent = `Local models: online (${detectedLmModels.length})`;
      lmBadge.className = "badge ok";
      playgroundModel = data.lmStudio.playgroundModel || null;
      selectPlaygroundModel();
    } else {
      detectedLmModels = [];
      lmBadge.textContent = data.mockAllowed === false || window.GUEST?.on ? "Local models: offline" : "Local models: offline (using the mock model)";
      lmBadge.className = "badge muted";
    }
    const lsBadge = document.getElementById("lsBadge");
    if (data.langsmith && lsBadge) {
      if (!lsInitializedFromHealth) {
        lsInitializedFromHealth = true;
        if (langsmithEnabledInput) langsmithEnabledInput.checked = Boolean(data.langsmith.enabled);
        if (langsmithProjectInput && data.langsmith.project) langsmithProjectInput.value = data.langsmith.project;
        if (langsmithEndpointInput && data.langsmith.endpoint) langsmithEndpointInput.value = data.langsmith.endpoint;
      }
      if (data.langsmith.enabled && data.langsmith.hasEnvKey) {
        lsBadge.textContent = `LangSmith: ready (${data.langsmith.project})`;
        lsBadge.className = "badge ok";
      } else if (data.langsmith.enabled) {
        lsBadge.textContent = "LangSmith: key needed";
        lsBadge.className = "badge muted";
      } else {
        lsBadge.textContent = "LangSmith: local spans";
        lsBadge.className = "badge muted";
      }
    }
    const lfBadge = document.getElementById("lfBadge");
    if (data.langfuse && lfBadge) {
      if (!lfInitializedFromHealth) {
        lfInitializedFromHealth = true;
        if (langfuseEnabledInput) langfuseEnabledInput.checked = Boolean(data.langfuse.enabled);
        if (langfuseBaseUrlInput && data.langfuse.baseUrl) langfuseBaseUrlInput.value = data.langfuse.baseUrl;
      }
      if (data.langfuse.enabled && data.langfuse.hasEnvKeys) {
        lfBadge.textContent = "Langfuse: ready";
        lfBadge.className = "badge ok";
      } else if (data.langfuse.enabled) {
        lfBadge.textContent = "Langfuse: keys needed";
        lfBadge.className = "badge muted";
      } else {
        lfBadge.textContent = "Langfuse: local spans";
        lfBadge.className = "badge muted";
      }
    }
  } catch {
    // ignore
  }
}

function tableToCsvPreview(t, maxRows = 120) {
  const header = t.headers.join(",");
  const slice = t.rows.slice(0, maxRows);
  const rows = slice.map((r) => t.headers.map((h) => JSON.stringify(r[h] ?? "")).join(","));
  if (t.rows.length > maxRows) {
    rows.push(`# ... ${t.rows.length - maxRows} more rows held in full parsed buffer`);
  }
  return [header, ...rows].join("\n");
}

async function loadSamples() {
  uploadedTables = null;
  uploadedDatasetId = null;
  lastBatchJobId = null;
  if (uploadStatusLabel) uploadStatusLabel.textContent = "";
  const res = await fetch("/api/sample");
  const data = await res.json();
  rawDataInput.value = data.customersCsv;
  secondaryDataInput.value = data.ordersCsv;
}

document.getElementById("loadSampleBtn").addEventListener("click", () => {
  loadSamples();
  queryInput.value = "Summarize urgent KYC or escalated issues for Aarav Sharma and Priya Nair.";
});

document.getElementById("loadInventoryBtn").addEventListener("click", () => {
  uploadedTables = null;
  uploadedDatasetId = null;
  lastBatchJobId = null;
  if (uploadStatusLabel) uploadStatusLabel.textContent = "";
  rawDataInput.value = INVENTORY_MEDICAL_SAMPLE;
  secondaryDataInput.value = "";
  queryInput.value = "Which stock items and patients need follow-up for Aarav Sharma?";
});

rawDataInput.addEventListener("input", () => {
  if (uploadedTables || uploadedDatasetId) {
    uploadedTables = null;
    uploadedDatasetId = null;
    lastBatchJobId = null;
    if (uploadStatusLabel) uploadStatusLabel.textContent = "Manual text edit active (using textarea input)";
  }
});

secondaryDataInput.addEventListener("input", () => {
  if (uploadedTables || uploadedDatasetId) {
    uploadedTables = null;
    uploadedDatasetId = null;
    lastBatchJobId = null;
    if (uploadStatusLabel) uploadStatusLabel.textContent = "Manual text edit active (using textarea input)";
  }
});

fileInput.addEventListener("change", async () => {
  const file = fileInput.files?.[0];
  if (!file) return;
  lastBatchJobId = null;
  if (uploadStatusLabel) uploadStatusLabel.textContent = `Ingesting ${file.name}...`;
  try {
    const fd = new FormData();
    fd.append("file", file);
    const res = await fetch("/api/ingest", { method: "POST", body: fd });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error || `Upload failed (${res.status})`);
    const previewList = Array.isArray(json.previewTables) && json.previewTables.length > 0 ? json.previewTables : json.tables;
    if (json.datasetId && Array.isArray(previewList) && previewList.length > 0) {
      uploadedDatasetId = json.datasetId;
      uploadedTables = Array.isArray(json.tables) ? json.tables : null;
      const totalRows = json.totalRows ?? previewList.reduce((acc, t) => acc + t.rows.length, 0);
      const sheetCount = Array.isArray(json.summary) ? json.summary.length : previewList.length;
      if (uploadStatusLabel) {
        uploadStatusLabel.textContent = `Loaded ${file.name}: ${sheetCount} sheet(s), ${totalRows.toLocaleString()} rows (server datasetId=${json.datasetId} ready for batching)`;
      }
      rawDataInput.value = tableToCsvPreview(previewList[0]);
      secondaryDataInput.value = previewList[1] ? tableToCsvPreview(previewList[1]) : "";
    } else {
      uploadedTables = null;
      uploadedDatasetId = null;
      if (uploadStatusLabel) uploadStatusLabel.textContent = `No non-empty tables found in ${file.name}`;
    }
  } catch (err) {
    uploadedTables = null;
    uploadedDatasetId = null;
    if (uploadStatusLabel) uploadStatusLabel.textContent = `Upload error: ${err.message}`;
  }
});

document.getElementById("clearVaultBtn").addEventListener("click", async () => {
  await fetch("/api/vault/clear", { method: "POST" });
  document.getElementById("cacheStatusLabel").textContent = "Vault & Caches cleared";
  refreshHealth();
});

async function exportCloaked(format) {
  const csvBtn = document.getElementById("exportCsvBtn");
  const xlsxBtn = document.getElementById("exportXlsxBtn");
  const payloadBtn = document.getElementById("exportPayloadBtn");
  const activeBtn = format === "csv" ? csvBtn : format === "xlsx" ? xlsxBtn : payloadBtn;
  const origText = activeBtn.textContent;
  csvBtn.disabled = true;
  xlsxBtn.disabled = true;
  if (payloadBtn) payloadBtn.disabled = true;
  activeBtn.textContent = `Exporting ${format.toUpperCase()}...`;
  if (uploadStatusLabel) uploadStatusLabel.textContent = `Cloaking & preparing ${format.toUpperCase()} download...`;

  try {
    // Use completed batch job cache if available for instant zero-rework download
    if (lastBatchJobId) {
      const batchRes = await fetch(`/api/batch/${lastBatchJobId}/download?format=${encodeURIComponent(format)}`);
      if (batchRes.ok) {
        const blob = await batchRes.blob();
        const outName = format === "payload" ? "cloaked-payload.json" : `cloaked-output.${format}`;
        triggerBlobDownload(blob, outName);
        if (uploadStatusLabel) uploadStatusLabel.textContent = `Downloaded ${outName} (${blob.size} bytes, cached from batch)`;
        return;
      }
    }

    const res = await fetch("/api/cloak", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        datasetId: uploadedDatasetId || undefined,
        tables: !uploadedDatasetId && uploadedTables && uploadedTables.length > 0 ? uploadedTables : undefined,
        rawText: rawDataInput.value,
        batchSize: Number(batchSizeSelect?.value) || 500,
        enableHybridSemantic: activeVariant !== "v1",
        exportFormat: format
      })
    });
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(errJson.error || `Export failed (${res.status})`);
    }
    const blob = await res.blob();
    const outName = format === "payload" ? "cloaked-payload.json" : `cloaked-output.${format}`;
    triggerBlobDownload(blob, outName);
    if (uploadStatusLabel) uploadStatusLabel.textContent = `Downloaded ${outName} (${blob.size} bytes)`;
    refreshHealth();
  } catch (err) {
    if (uploadStatusLabel) uploadStatusLabel.textContent = `Download error: ${err.message}`;
  } finally {
    csvBtn.disabled = false;
    xlsxBtn.disabled = false;
    if (payloadBtn) payloadBtn.disabled = false;
    activeBtn.textContent = origText;
  }
}

document.getElementById("exportCsvBtn").addEventListener("click", () => exportCloaked("csv"));
document.getElementById("exportXlsxBtn").addEventListener("click", () => exportCloaked("xlsx"));
document.getElementById("exportPayloadBtn")?.addEventListener("click", () => exportCloaked("payload"));

async function runRoundtripCheck() {
  const btn = document.getElementById("roundtripBtn");
  const quickBtn = document.getElementById("quickRoundtripBtn");
  const orig = btn.textContent;
  btn.disabled = true;
  if (quickBtn) quickBtn.disabled = true;
  btn.textContent = "Batch Processing...";
  const batchSize = Number(batchSizeSelect?.value) || 500;
  if (roundtripStatusLabel) roundtripStatusLabel.textContent = `Starting batched encode + decode (${batchSize} rows/batch)...`;
  if (batchProgressWrap) batchProgressWrap.style.display = "block";
  if (batchProgressBar) batchProgressBar.style.width = "0%";
  if (batchProgressText) batchProgressText.textContent = "Starting batch job...";

  try {
    const startRes = await fetch("/api/batch/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        datasetId: uploadedDatasetId || undefined,
        tables: !uploadedDatasetId && uploadedTables && uploadedTables.length > 0 ? uploadedTables : undefined,
        rawText: rawDataInput.value,
        secondaryRawText: secondaryDataInput.value,
        batchSize,
        enableHybridSemantic: activeVariant !== "v1",
        allowHybridFuzzy: activeVariant !== "v1",
        langsmith: getLangSmithPayload(),
        langfuse: getLangfusePayload(),
        sampleLimit: 8
      })
    });
    const startData = await startRes.json();
    if (!startRes.ok) throw new Error(startData.error || `Batch start failed (${startRes.status})`);

    let status = startData;
    while (status.status === "running") {
      if (batchProgressBar) batchProgressBar.style.width = `${status.percent}%`;
      if (batchProgressText) {
        const etaSec = (status.etaMs / 1000).toFixed(1);
        batchProgressText.textContent =
          `[${status.currentSheetName}] Batch ${status.currentBatch}/${status.totalBatches} · ` +
          `${status.processedRows.toLocaleString()}/${status.totalRows.toLocaleString()} rows (${status.percent}%) · ` +
          `${status.rowsPerSec.toLocaleString()} rows/s · ETA ${etaSec}s`;
      }
      await new Promise((r) => setTimeout(r, 350));
      const pollRes = await fetch(`/api/batch/${status.jobId}`);
      status = await pollRes.json();
      if (!pollRes.ok) throw new Error(status.error || `Batch poll failed (${pollRes.status})`);
    }

    if (status.status === "failed") {
      throw new Error(status.error || "Batch processing failed");
    }

    if (batchProgressBar) batchProgressBar.style.width = "100%";
    if (batchProgressText) {
      batchProgressText.textContent =
        `Completed ${status.totalBatches} batch(es), ${status.totalRows.toLocaleString()} rows in ${(status.elapsedMs / 1000).toFixed(2)}s ` +
        `(${status.rowsPerSec.toLocaleString()} rows/s)`;
    }

    lastBatchJobId = status.jobId;
    const data = status.report;
    lastRoundtripPayloads = null;
    lastRoundtripReport = data;
    renderVisualProof(data);

    const totalExact = data.sheets.reduce((s, x) => s + x.exactMatchCells, 0);
    const totalMismatch = data.sheets.reduce((s, x) => s + x.mismatchedCells, 0);
    const allOk = data.sheets.every((s) => s.integrityOk);
    const allCryptoMatch = data.sheets.every((s) => s.sourceIntegrityMatch === true);
    if (roundtripStatusLabel) {
      const lfStatus = data.langfuse?.traced
        ? `traced (${data.langfuse.traceId.slice(0, 8)})`
        : data.langfuse?.error || "local spans";
      const lsStatus = data.langsmith?.traced
        ? `traced (${data.langsmith.traceId.slice(0, 8)})`
        : data.langsmith?.error || "local spans";
      roundtripStatusLabel.textContent =
        `PayloadHMAC=${allOk ? "VERIFIED" : "FAILED"} | Before<->After=${allCryptoMatch ? "MATCH" : "CHECK"} | ` +
        `Exact=${totalExact} | Mismatches=${totalMismatch} | Langfuse=${lfStatus} | LangSmith=${lsStatus}`;
    }

    if (observabilityBox) {
      observabilityBox.textContent = JSON.stringify(
        {
          jobId: status.jobId,
          batchSize: status.batchSize,
          totalBatches: status.totalBatches,
          elapsedMs: status.elapsedMs,
          rowsPerSec: status.rowsPerSec,
          langfuse: data.langfuse,
          langsmith: data.langsmith,
          vaultEpoch: data.vaultEpoch,
          vaultSize: data.vaultSize,
          sheets: data.sheets.map((s) => ({
            sheetName: s.sheetName,
            rowCount: s.rowCount,
            chunkCount: s.chunkCount,
            encodeMs: s.encodeMs,
            decodeMs: s.decodeMs,
            integrityOk: s.integrityOk,
            integrityHmac: s.integrity,
            sourceDigestBefore: s.sourceDigestBefore,
            sourceDigestAfter: s.sourceDigestAfter,
            sourceIntegrityMatch: s.sourceIntegrityMatch,
            restoredCells: s.restoredCells,
            exactMatchCells: s.exactMatchCells,
            oneWayCells: s.oneWayCells,
            mismatchedCells: s.mismatchedCells,
            unknownTokens: s.unknownTokens,
            residualWarnings: s.residualWarnings,
            mismatchSamples: s.mismatchSamples
          }))
        },
        null,
        2
      );
    }
    refreshHealth();
    return status.jobId;
  } catch (err) {
    if (roundtripStatusLabel) roundtripStatusLabel.textContent = `Batch error: ${err.message}`;
    return null;
  } finally {
    btn.disabled = false;
    if (quickBtn) quickBtn.disabled = false;
    btn.textContent = orig;
  }
}

async function exportDecoded(format) {
  try {
    if (lastBatchJobId) {
      if (roundtripStatusLabel) roundtripStatusLabel.textContent = `Preparing decoded ${format.toUpperCase()} download from batch ${lastBatchJobId}...`;
      const res = await fetch(`/api/batch/${lastBatchJobId}/download?format=${encodeURIComponent(`decoded-${format}`)}`);
      if (res.ok) {
        const blob = await res.blob();
        const outName = `decoded-output.${format}`;
        triggerBlobDownload(blob, outName);
        if (roundtripStatusLabel) roundtripStatusLabel.textContent = `Downloaded ${outName} (${blob.size} bytes)`;
        return;
      }
    }

    let payloads = lastRoundtripPayloads;
    if (!payloads || payloads.length === 0) {
      const jobId = await runRoundtripCheck();
      if (jobId) {
        const res = await fetch(`/api/batch/${jobId}/download?format=${encodeURIComponent(`decoded-${format}`)}`);
        if (!res.ok) throw new Error(`Decode export failed (${res.status})`);
        const blob = await res.blob();
        const outName = `decoded-output.${format}`;
        triggerBlobDownload(blob, outName);
        if (roundtripStatusLabel) roundtripStatusLabel.textContent = `Downloaded ${outName} (${blob.size} bytes)`;
        return;
      }
      return;
    }

    if (roundtripStatusLabel) roundtripStatusLabel.textContent = `Decoding & preparing ${format.toUpperCase()} download...`;
    const res = await fetch("/api/decode", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        payloads,
        allowHybridFuzzy: activeVariant !== "v1",
        exportFormat: format
      })
    });
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(errJson.error || `Decode export failed (${res.status})`);
    }
    const blob = await res.blob();
    const outName = `decoded-output.${format}`;
    triggerBlobDownload(blob, outName);
    if (roundtripStatusLabel) roundtripStatusLabel.textContent = `Downloaded ${outName} (${blob.size} bytes)`;
  } catch (err) {
    if (roundtripStatusLabel) roundtripStatusLabel.textContent = `Decode download error: ${err.message}`;
  }
}

document.getElementById("roundtripBtn")?.addEventListener("click", () => runRoundtripCheck());
document.getElementById("quickRoundtripBtn")?.addEventListener("click", async () => {
  await runRoundtripCheck();
  document.getElementById("integrityKpis")?.scrollIntoView({ behavior: "smooth", block: "center" });
});
document.getElementById("changedOnlyToggle")?.addEventListener("change", () => {
  if (lastRoundtripReport) renderVisualProof(lastRoundtripReport);
});
document.getElementById("exportProofBtn")?.addEventListener("click", async () => {
  if (!lastRoundtripReport) {
    await runRoundtripCheck();
  }
  if (!lastRoundtripReport) return;
  const blob = new Blob([JSON.stringify(lastRoundtripReport, null, 2)], { type: "application/json;charset=utf-8" });
  triggerBlobDownload(blob, "swaparang-integrity-report.json");
});
document.getElementById("exportDecodedXlsxBtn")?.addEventListener("click", () => exportDecoded("xlsx"));
document.getElementById("exportDecodedCsvBtn")?.addEventListener("click", () => exportDecoded("csv"));

document.getElementById("decodePayloadFileInput")?.addEventListener("change", async (ev) => {
  const file = ev.target.files?.[0];
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text());
    const payloads = parsed.multiSheet && Array.isArray(parsed.sheets)
      ? parsed.sheets
      : [{ sheetName: "Decoded", payload: parsed }];
    lastRoundtripPayloads = payloads;

    const res = await fetch("/api/decode", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ payloads, allowHybridFuzzy: activeVariant !== "v1" })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `Decode failed (${res.status})`);

    if (roundtripStatusLabel) {
      roundtripStatusLabel.textContent = `Decoded ${file.name}: ${data.sheets.length} sheet(s) verified`;
    }
    if (observabilityBox) {
      observabilityBox.textContent = JSON.stringify(
        {
          sourceFile: file.name,
          sheets: data.sheets.map((s) => ({
            sheetName: s.sheetName,
            integrityOk: s.decoded.ok,
            restoredCount: s.decoded.restoredCount,
            unknownTokens: s.decoded.unknownTokens,
            residualWarnings: s.decoded.residualWarnings,
            sampleDecodedRows: s.decoded.rows.slice(0, 10)
          }))
        },
        null,
        2
      );
    }
  } catch (err) {
    if (roundtripStatusLabel) roundtripStatusLabel.textContent = `Payload decode error: ${err.message}`;
  }
});

document.getElementById("downloadAnswerBtn")?.addEventListener("click", () => {
  const text = document.getElementById("restoredBox")?.textContent || "";
  if (!text.trim()) return;
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `restored-answer-${activeVariant}.txt`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
});

document.getElementById("runBtn").addEventListener("click", async () => {
  const runBtn = document.getElementById("runBtn");
  runBtn.disabled = true;
  runBtn.textContent = `Running ${activeVariant.toUpperCase()}...`;

  try {
    const res = await fetch(`/api/${activeVariant}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        query: queryInput.value,
        datasetId: uploadedDatasetId || undefined,
        tables: !uploadedDatasetId && uploadedTables && uploadedTables.length > 0 ? uploadedTables : undefined,
        rawText: rawDataInput.value,
        secondaryRawText: secondaryDataInput.value,
        provider: {
          provider: providerSelect.value,
          model: modelInput.value,
          baseUrl: baseUrlInput.value || undefined,
          apiKey: apiKeyInput.value || undefined,
          embeddingModel: embedModelInput.value || undefined,
          maxTokens: Number(maxTokensInput?.value) || 2048
        },
        langsmith: getLangSmithPayload(),
        langfuse: getLangfusePayload()
      })
    });
    const data = await res.json();
    if (!res.ok) {
      if (data.guardrails) {
        renderGuardFindings(data.guardrails, true);
        refreshEvalMetrics();
        document.getElementById("evalDashboard")?.scrollIntoView({ behavior: "smooth", block: "start" });
      }
      throw new Error(data.error || "Pipeline failed");
    }
    const t = data.trace;
    renderGuardFindings(t.guardrails, false);
    renderRunEval(t);

    document.getElementById("cacheStatusLabel").textContent =
      `${t.cacheStatus.cacheReason} (promptHit=${t.cacheStatus.promptCacheHit}, ansHit=${t.cacheStatus.answerCacheHit})`;
    document.getElementById("timingLabel").textContent =
      `total ${t.timingsMs.total}ms (cloak=${t.timingsMs.profileAndCloak}ms, retrieve=${t.timingsMs.retrieve}ms, llm=${t.timingsMs.llmCall}ms, decode=${t.timingsMs.decode}ms)`;
    document.getElementById("retrievedLabel").textContent =
      `rows [${t.retrievedRowIndices.map((i) => i + 1).join(", ")}] | cols: ${t.prunedColumns.join(", ")}`;

    document.getElementById("cloakedQueryBox").textContent =
      `Cloaked Prompt Sent Locally:\n${t.cloakedQuery}\n\nCitations Verified: ${JSON.stringify(t.citations)}\nResidual Warnings: ${JSON.stringify(t.residualFakeWarnings)}`;
    document.getElementById("outboundBox").textContent = JSON.stringify(t.outboundPayload, null, 2);
    document.getElementById("restoredBox").textContent = t.restoredResponse;
    document.getElementById("rawReplyBox").textContent = t.rawModelResponse;
    document.getElementById("columnsBox").textContent = JSON.stringify(
      { columns: t.columns, reviewItems: t.reviewItems, entityGraphSummary: t.entityGraphSummary ?? null },
      null,
      2
    );

    const vaultRes = await fetch("/api/vault");
    const vaultJson = await vaultRes.json();
    document.getElementById("auditBox").textContent = JSON.stringify(
      { auditSummary: t.auditSummary, vaultRecordCount: vaultJson.size, vaultSample: vaultJson.records.slice(0, 12) },
      null,
      2
    );
    if (observabilityBox && (t.langfuse || t.langsmith)) {
      observabilityBox.textContent = JSON.stringify({ langfuse: t.langfuse, langsmith: t.langsmith }, null, 2);
      const lfBadge = document.getElementById("lfBadge");
      if (lfBadge && t.langfuse) {
        if (t.langfuse.traced) {
          lfBadge.textContent = `Langfuse: traced (${t.langfuse.traceId.slice(0, 8)})`;
          lfBadge.className = "badge ok";
        } else if (t.langfuse.error) {
          lfBadge.textContent = "Langfuse: error";
          lfBadge.className = "badge muted";
        }
      }
      const lsBadge = document.getElementById("lsBadge");
      if (lsBadge && t.langsmith) {
        if (t.langsmith.traced) {
          lsBadge.textContent = `LangSmith: traced (${t.langsmith.traceId.slice(0, 8)})`;
          lsBadge.className = "badge ok";
        } else if (t.langsmith.error) {
          lsBadge.textContent = "LangSmith: error";
          lsBadge.className = "badge muted";
        }
      }
    }
    refreshHealth();
  } catch (err) {
    document.getElementById("restoredBox").textContent = `Error: ${err.message}`;
  } finally {
    runBtn.disabled = false;
    runBtn.textContent = "Run Active Variant Pipeline";
  }
});

setActiveTab(activeVariant);
loadSamples();
refreshHealth();

// ======================================================================
// Evaluation & observability dashboard (value-free metrics from /api/metrics)
// ======================================================================
const VIZ = {
  stages: [
    { key: "cloak", label: "Profile + cloak", color: "var(--series-1)" },
    { key: "retrieve", label: "Retrieve", color: "var(--series-2)" },
    { key: "llm", label: "LLM call", color: "var(--series-3)" },
    { key: "decode", label: "Decode", color: "var(--series-4)" }
  ],
  fidelity: [
    { key: "exactMatchCells", label: "Exact match", color: "var(--series-1)" },
    { key: "oneWayCells", label: "One-way (suppressed / generalised)", color: "var(--series-2)" },
    { key: "mismatchedCells", label: "Mismatch", color: "var(--series-3)" }
  ],
  lastSnapshot: null,
  lastColumns: null,
  lastFidelity: null
};
const SVG_NS = "http://www.w3.org/2000/svg";

function svgEl(tag, attrs = {}, text) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  if (text !== undefined) el.textContent = text;
  return el;
}

function fmtMs(ms) {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return "—";
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms).toLocaleString()} ms`;
}
function fmtPct(x) {
  return x === null || x === undefined ? "—" : `${Math.round(x * 100)}%`;
}
function niceStep(raw) {
  const pow = Math.pow(10, Math.floor(Math.log10(Math.max(raw, 1e-9))));
  const n = raw / pow;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * pow;
}
function niceTicks(max, count = 4) {
  if (!(max > 0)) return [0, 1];
  const step = niceStep(max / count);
  const top = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = 0; v <= top + step / 2; v += step) ticks.push(Number(v.toFixed(6)));
  return ticks;
}
function fmtTick(v) {
  return v >= 10000 ? `${Math.round(v / 1000)}K` : v.toLocaleString();
}
/** Bar/segment path: square at the baseline, optional 4px rounded data-end */
function barPath(x, y, w, h, roundEnd, dir = "up") {
  if (h <= 0 || w <= 0) return "";
  const r = roundEnd ? Math.min(4, w / 2, h / 2) : 0;
  if (dir === "up") {
    return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
  }
  // "right": baseline on the left, data-end on the right
  return `M${x},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h - r}Q${x + w},${y + h} ${x + w - r},${y + h}H${x}Z`;
}

// ---------- tooltip ----------
const vizTooltip = document.getElementById("vizTooltip");
function showTooltip(evt, title, rows) {
  if (!vizTooltip) return;
  vizTooltip.innerHTML =
    `<div class="tt-title">${escapeHtml(title)}</div>` +
    rows
      .map(
        (r) =>
          `<div class="tt-row"><span>${r.color ? `<i class="swatch" style="background:${r.color}"></i>` : ""}${escapeHtml(r.label)}</span><strong>${escapeHtml(r.value)}</strong></div>`
      )
      .join("");
  vizTooltip.hidden = false;
  const pad = 14;
  const rect = vizTooltip.getBoundingClientRect();
  let left = evt.clientX + pad;
  let top = evt.clientY + pad;
  if (left + rect.width > window.innerWidth - 8) left = evt.clientX - rect.width - pad;
  if (top + rect.height > window.innerHeight - 8) top = evt.clientY - rect.height - pad;
  vizTooltip.style.left = `${Math.max(8, left)}px`;
  vizTooltip.style.top = `${Math.max(8, top)}px`;
}
function hideTooltip() {
  if (vizTooltip) vizTooltip.hidden = true;
}

function renderLegend(el, items) {
  if (!el) return;
  el.innerHTML = items
    .map((i) => `<span class="key"><i class="swatch" style="background:${i.color}"></i>${escapeHtml(i.label)}</span>`)
    .join("");
}

// ---------- KPI tiles ----------
function statusChip(kind, label) {
  return `<span class="status-chip ${kind}"><i class="dot"></i>${escapeHtml(label)}</span>`;
}
function renderEvalKpis(snapshot) {
  const host = document.getElementById("evalKpis");
  if (!host) return;
  const last = snapshot?.runs?.[snapshot.runs.length - 1];
  const sum = snapshot?.summary;
  const sub = document.getElementById("evalSubtitle");
  if (sub) {
    sub.textContent = last
      ? `${snapshot.total} run${snapshot.total === 1 ? "" : "s"} this session. Latest: run #${last.id} on ${last.variant.toUpperCase()} via ${last.provider}. No real or synthetic values are stored.`
      : "Value-free metrics per run. No real or synthetic values are stored. Run a prompt to start.";
  }
  if (!last) {
    host.innerHTML = `<div class="viz-empty">No runs yet. Run the active variant pipeline to populate these metrics.</div>`;
    return;
  }
  const p = last.privacy;
  const tiles = [
    {
      label: "Real PII on the wire",
      value: p.realValuesOnWire === 0 ? `0 ${statusChip("good", "Clean")}` : `${p.realValuesOnWire} ${statusChip("critical", "Leak")}`,
      sub:
        p.realValuesOnWire > 0
          ? `Concepts: ${p.leakConcepts.join(", ")}`
          : last.cache.answerHit
          ? `Answer cache hit: nothing sent. ${sum.leakRuns} leaking of ${sum.runs} runs`
          : `${sum.leakRuns} leaking run${sum.leakRuns === 1 ? "" : "s"} of ${sum.runs} this session`
    },
    {
      label: "Unvaulted PII-shaped spans",
      value: p.unvaultedPiiShapes === 0 ? `0 ${statusChip("good", "None")}` : `${p.unvaultedPiiShapes} ${statusChip("warning", "Review")}`,
      sub:
        p.unvaultedPiiShapes > 0
          ? `Shapes: ${p.unvaultedConcepts.join(", ")}`
          : last.cache.answerHit
          ? "Answer cache hit: nothing sent"
          : `${p.fakesOnWire} synthetic tokens sent`
    },
    {
      label: "Restore rate",
      value: fmtPct(last.restore.restoreRate),
      sub:
        last.restore.restoreRate === null
          ? last.cache.answerHit
            ? "Served from answer cache"
            : "No synthetic tokens in the reply"
          : `${last.restore.fakesInReply} restored, ${last.restore.residualWarnings} unresolved`
    },
    {
      label: "Citation validity",
      value: fmtPct(last.citations.validity),
      sub: last.citations.total ? `${last.citations.valid} of ${last.citations.total} cited rows were retrieved` : "No row citations in the reply"
    },
    {
      label: "Context reduction",
      value: fmtPct(last.retrieval.contextReduction),
      sub: `${last.retrieval.rowsRetrieved}/${last.retrieval.rowsTotal} rows, ${last.retrieval.colsSent}/${last.retrieval.colsTotal} columns, ~${last.tokens.promptEst.toLocaleString()} tokens`
    },
    {
      label: "Latency",
      value: fmtMs(last.latencyMs.total),
      sub: `Session p50 ${fmtMs(sum.latencyP50)}, p95 ${fmtMs(sum.latencyP95)}`
    },
    {
      label: "Cache hit rate",
      value: fmtPct(sum.cacheHitRate),
      sub: `Latest: ${last.cache.answerHit ? "answer cache hit" : last.cache.promptHit ? "prompt cache hit" : "fresh execution"}`
    },
    {
      label: "Guardrail findings",
      value:
        last.guardrails.findings === 0
          ? `0 ${statusChip("good", "None")}`
          : `${last.guardrails.findings} ${statusChip(last.guardrails.redactions > 0 ? "warning" : "good", last.guardrails.redactions > 0 ? "Redacted" : "Warned")}`,
      sub: `${snapshot.guardrails?.blockedRequests ?? 0} blocked request${snapshot.guardrails?.blockedRequests === 1 ? "" : "s"}, ${snapshot.guardrails?.runsWithFindings ?? 0} runs with findings`
    },
    {
      label: "Auto-classified columns",
      value: `${last.classification.auto}/${last.classification.columns}`,
      sub: `${last.classification.review} review, ${last.classification.ignore} scanned as text, mean conf ${last.classification.meanConfidence ?? "—"}`
    }
  ];
  host.innerHTML = tiles
    .map(
      (t) =>
        `<div class="stat"><div class="stat-label">${escapeHtml(t.label)}</div><div class="stat-value">${t.value}</div><div class="stat-sub">${escapeHtml(t.sub)}</div></div>`
    )
    .join("");
}

// ---------- Latency by stage (stacked columns) ----------
function renderLatencyChart(runs) {
  const host = document.getElementById("latencyPlot");
  const tableHost = document.getElementById("latencyTable");
  renderLegend(document.getElementById("latencyLegend"), VIZ.stages);
  if (!host) return;
  host.innerHTML = "";
  if (!runs || runs.length === 0) {
    host.innerHTML = `<div class="viz-empty">No runs yet.</div>`;
    if (tableHost) tableHost.innerHTML = "";
    return;
  }
  const W = Math.max(260, host.clientWidth || 480);
  const H = 190;
  const m = { top: 10, right: 6, bottom: 30, left: 48 };
  const iw = W - m.left - m.right;
  const ih = H - m.top - m.bottom;
  const maxTotal = Math.max(...runs.map((r) => VIZ.stages.reduce((s, st) => s + (r.latencyMs[st.key] || 0), 0)));
  const ticks = niceTicks(maxTotal);
  const yMax = ticks[ticks.length - 1] || 1;
  const y = (v) => m.top + ih - (v / yMax) * ih;
  const band = iw / runs.length;
  const barW = Math.min(24, Math.max(4, band * 0.62));
  const every = Math.ceil(runs.length / Math.max(1, Math.floor(iw / 26)));

  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, height: H, role: "img", "aria-label": "Latency by stage for recent runs" });
  for (const t of ticks) {
    svg.appendChild(svgEl("line", { x1: m.left, x2: W - m.right, y1: y(t), y2: y(t), stroke: t === 0 ? "var(--viz-axis)" : "var(--viz-grid)", "stroke-width": 1 }));
    svg.appendChild(svgEl("text", { x: m.left - 6, y: y(t) + 3.5, "text-anchor": "end", "font-size": 10, fill: "var(--muted)" }, fmtTick(t)));
  }

  runs.forEach((r, i) => {
    const cx = m.left + band * i + band / 2;
    const x = cx - barW / 2;
    const g = svgEl("g");
    const bandRect = svgEl("rect", { x: m.left + band * i, y: m.top, width: band, height: ih, class: "hover-band", rx: 3 });
    g.appendChild(bandRect);
    const vals = VIZ.stages.map((st) => r.latencyMs[st.key] || 0);
    const topIdx = vals.reduce((acc, v, k) => (v > 0 ? k : acc), -1);
    let acc = 0;
    VIZ.stages.forEach((st, k) => {
      const v = vals[k];
      if (v <= 0) return;
      const y0 = y(acc);
      const y1 = y(acc + v);
      acc += v;
      // 2px surface gap between stacked segments (taken from the top of each lower segment)
      const gap = k === topIdx ? 0 : 2;
      const h = y0 - y1 - gap;
      if (h <= 0.5) return;
      g.appendChild(svgEl("path", { d: barPath(x, y1 + gap, barW, h, k === topIdx, "up"), fill: st.color }));
    });
    if (i % every === 0 || i === runs.length - 1) {
      g.appendChild(svgEl("text", { x: cx, y: H - m.bottom + 13, "text-anchor": "middle", "font-size": 10, fill: "var(--muted)" }, r.variant));
      g.appendChild(svgEl("text", { x: cx, y: H - m.bottom + 24, "text-anchor": "middle", "font-size": 9, fill: "var(--muted)" }, `#${r.id}`));
    }
    const hit = svgEl("rect", { x: m.left + band * i, y: m.top, width: band, height: ih + m.bottom - 4, class: "hit" });
    hit.addEventListener("mousemove", (e) => {
      bandRect.classList.add("on");
      showTooltip(e, `Run #${r.id} · ${r.variant.toUpperCase()} · ${r.provider}`, [
        ...VIZ.stages.map((st) => ({ label: st.label, value: fmtMs(r.latencyMs[st.key]), color: st.color })),
        { label: "Total", value: fmtMs(r.latencyMs.total) },
        { label: "Cache", value: r.cache.answerHit ? "answer hit" : r.cache.promptHit ? "prompt hit" : "miss" }
      ]);
    });
    hit.addEventListener("mouseleave", () => {
      bandRect.classList.remove("on");
      hideTooltip();
    });
    g.appendChild(hit);
    svg.appendChild(g);
  });
  host.appendChild(svg);

  if (tableHost) {
    tableHost.innerHTML =
      `<table class="data-table"><thead><tr><th>Run</th><th>Variant</th>${VIZ.stages.map((s) => `<th class="num">${escapeHtml(s.label)}</th>`).join("")}<th class="num">Total</th></tr></thead><tbody>` +
      runs
        .slice()
        .reverse()
        .map(
          (r) =>
            `<tr><td>#${r.id}</td><td>${r.variant}</td>${VIZ.stages.map((s) => `<td class="num">${fmtMs(r.latencyMs[s.key])}</td>`).join("")}<td class="num">${fmtMs(r.latencyMs.total)}</td></tr>`
        )
        .join("") +
      `</tbody></table>`;
  }
}

// ---------- Column classification confidence (horizontal bars, one series) ----------
function renderClassificationChart(columns) {
  const host = document.getElementById("classPlot");
  if (!host) return;
  host.innerHTML = "";
  if (!columns || columns.length === 0) {
    host.innerHTML = `<div class="viz-empty">Run a prompt to see how each column was classified.</div>`;
    return;
  }
  const rows = columns.slice().sort((a, b) => b.confidence - a.confidence);
  const W = Math.max(260, host.clientWidth || 480);
  const rowH = 28;
  const labelW = Math.min(170, Math.round(W * 0.38));
  const m = { top: 16, right: 40, bottom: 6, left: labelW };
  const iw = W - m.left - m.right;
  const H = m.top + rows.length * rowH + m.bottom;
  const x = (v) => m.left + v * iw;
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, height: H, role: "img", "aria-label": "Classification confidence per column" });

  for (const t of [0, 0.5, 0.8, 1]) {
    svg.appendChild(svgEl("line", { x1: x(t), x2: x(t), y1: m.top - 4, y2: H - m.bottom, stroke: t === 0 ? "var(--viz-axis)" : "var(--viz-grid)", "stroke-width": 1 }));
  }
  svg.appendChild(svgEl("text", { x: x(0.5), y: 9, "text-anchor": "middle", "font-size": 10, fill: "var(--muted)" }, "review 0.5"));
  svg.appendChild(svgEl("text", { x: x(0.8), y: 9, "text-anchor": "middle", "font-size": 10, fill: "var(--muted)" }, "auto 0.8"));

  const actionLabel = { auto: "auto", review: "review", ignore: "scanned" };
  rows.forEach((c, i) => {
    const yTop = m.top + i * rowH;
    const barH = 12;
    const by = yTop + (rowH - barH) / 2;
    const g = svgEl("g");
    const name = c.name.length > 22 ? `${c.name.slice(0, 21)}…` : c.name;
    g.appendChild(svgEl("text", { x: m.left - 8, y: by + 4, "text-anchor": "end", "font-size": 11, fill: "var(--text)" }, name));
    g.appendChild(svgEl("text", { x: m.left - 8, y: by + 16, "text-anchor": "end", "font-size": 9.5, fill: "var(--muted)" }, `${c.concept} · ${actionLabel[c.action] || c.action}`));
    const w = Math.max(0, x(c.confidence) - m.left);
    if (w > 0.5) g.appendChild(svgEl("path", { d: barPath(m.left, by, w, barH, true, "right"), fill: "var(--series-1)" }));
    g.appendChild(svgEl("text", { x: m.left + w + 5, y: by + 9.5, "font-size": 10.5, fill: "var(--text-secondary)" }, c.confidence.toFixed(2)));
    const hit = svgEl("rect", { x: 0, y: yTop, width: W, height: rowH, class: "hit" });
    hit.addEventListener("mousemove", (e) =>
      showTooltip(e, c.name, [
        { label: "Concept", value: c.concept },
        { label: "Confidence", value: c.confidence.toFixed(2) },
        { label: "Action", value: actionLabel[c.action] || c.action },
        { label: "Method", value: c.method },
        { label: "Handling", value: c.handling },
        { label: "Tier", value: String(c.tier) }
      ])
    );
    hit.addEventListener("mouseleave", hideTooltip);
    g.appendChild(hit);
    svg.appendChild(g);
  });
  host.appendChild(svg);
}

// ---------- Variant comparison (table: mixed scales, so no shared axis) ----------
function renderVariantTable(byVariant) {
  const host = document.getElementById("variantTable");
  if (!host) return;
  const vs = ["v1", "v2", "v3"].filter((v) => byVariant && byVariant[v]);
  if (vs.length === 0) {
    host.innerHTML = `<div class="viz-empty">Run more than one variant to compare them here.</div>`;
    return;
  }
  const cell = (v) => `<td class="num">${v}</td>`;
  host.innerHTML =
    `<div class="table-wrap" style="max-height:none;margin-top:0;"><table class="data-table compact"><thead><tr><th>Variant</th><th class="num">Runs</th><th class="num" title="Median total latency">p50</th><th class="num" title="95th percentile total latency">p95</th><th class="num" title="Prompt or answer cache hits">Cache</th><th title="Runs with real PII on the wire">Leaks</th><th class="num" title="Synthetic tokens restored in replies">Restore</th><th class="num" title="Cited rows that were retrieved">Cites</th><th class="num" title="Share of rows x columns not sent">Ctx cut</th></tr></thead><tbody>` +
    vs
      .map((v) => {
        const s = byVariant[v];
        const leak = s.leakRuns === 0 ? `<span class="pill ok">0 ✓</span>` : `<span class="pill bad">${s.leakRuns} ✕</span>`;
        return `<tr><td>${v.toUpperCase()}</td>${cell(s.runs)}${cell(fmtMs(s.latencyP50))}${cell(fmtMs(s.latencyP95))}${cell(fmtPct(s.cacheHitRate))}<td>${leak}</td>${cell(fmtPct(s.restoreRate))}${cell(fmtPct(s.citationValidity))}${cell(fmtPct(s.contextReduction))}</tr>`;
      })
      .join("") +
    `</tbody></table></div>`;
}

// ---------- Round-trip fidelity by column (stacked horizontal bars) ----------
function renderFidelityChart(sheet) {
  if (sheet) VIZ.lastFidelity = sheet;
  const s = VIZ.lastFidelity;
  const host = document.getElementById("fidelityPlot");
  renderLegend(document.getElementById("fidelityLegend"), VIZ.fidelity);
  if (!host) return;
  host.innerHTML = "";
  const cols = s && Array.isArray(s.perColumnStats) ? s.perColumnStats : [];
  if (cols.length === 0) {
    host.innerHTML = `<div class="viz-empty">Run "Encode + Decode Check" to see per-column round-trip fidelity.</div>`;
    return;
  }
  const W = Math.max(260, host.clientWidth || 480);
  const rowH = 22;
  const labelW = Math.min(150, Math.round(W * 0.32));
  const m = { top: 4, right: 44, bottom: 20, left: labelW };
  const iw = W - m.left - m.right;
  const H = m.top + cols.length * rowH + m.bottom;
  const maxCells = Math.max(...cols.map((c) => VIZ.fidelity.reduce((acc, f) => acc + (c[f.key] || 0), 0)), 1);
  const ticks = niceTicks(maxCells, 3);
  const xMax = ticks[ticks.length - 1] || 1;
  const x = (v) => m.left + (v / xMax) * iw;
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, height: H, role: "img", "aria-label": "Round-trip fidelity per column" });
  for (const t of ticks) {
    svg.appendChild(svgEl("line", { x1: x(t), x2: x(t), y1: m.top, y2: H - m.bottom, stroke: t === 0 ? "var(--viz-axis)" : "var(--viz-grid)", "stroke-width": 1 }));
    svg.appendChild(svgEl("text", { x: x(t), y: H - 6, "text-anchor": "middle", "font-size": 10, fill: "var(--muted)" }, fmtTick(t)));
  }
  cols.forEach((c, i) => {
    const yTop = m.top + i * rowH;
    const barH = 12;
    const by = yTop + (rowH - barH) / 2;
    const g = svgEl("g");
    const name = c.name.length > 20 ? `${c.name.slice(0, 19)}…` : c.name;
    g.appendChild(svgEl("text", { x: m.left - 8, y: by + 9.5, "text-anchor": "end", "font-size": 11, fill: "var(--text)" }, name));
    const vals = VIZ.fidelity.map((f) => c[f.key] || 0);
    const lastIdx = vals.reduce((acc, v, k) => (v > 0 ? k : acc), -1);
    let acc = 0;
    VIZ.fidelity.forEach((f, k) => {
      const v = vals[k];
      if (v <= 0) return;
      const x0 = x(acc);
      acc += v;
      const gap = k === lastIdx ? 0 : 2;
      const w = x(acc) - x0 - gap;
      if (w > 0.5) g.appendChild(svgEl("path", { d: barPath(x0, by, w, barH, k === lastIdx, "right"), fill: f.color }));
    });
    if (c.mismatchedCells > 0) {
      g.appendChild(svgEl("text", { x: x(acc) + 5, y: by + 9.5, "font-size": 10.5, fill: "var(--bad-ink)" }, `✕ ${c.mismatchedCells}`));
    }
    const hit = svgEl("rect", { x: 0, y: yTop, width: W, height: rowH, class: "hit" });
    hit.addEventListener("mousemove", (e) =>
      showTooltip(e, `${c.name} (${c.concept})`, [
        ...VIZ.fidelity.map((f) => ({ label: f.label, value: (c[f.key] || 0).toLocaleString(), color: f.color })),
        { label: "Cells cloaked", value: (c.cloakedCells || 0).toLocaleString() },
        { label: "Handling", value: c.handling }
      ])
    );
    hit.addEventListener("mouseleave", hideTooltip);
    g.appendChild(hit);
    svg.appendChild(g);
  });
  host.appendChild(svg);
}

// ---------- wiring ----------
async function refreshEvalMetrics() {
  try {
    const res = await fetch("/api/metrics?limit=40");
    if (!res.ok) return;
    const snap = await res.json();
    VIZ.lastSnapshot = snap;
    renderEvalKpis(snap);
    renderLatencyChart(snap.runs.slice(-20));
    renderVariantTable(snap.byVariant);
    renderGuardCategoryChart(snap.guardrails?.findingsByCategory);
  } catch {
    // dashboard is best-effort; the pipeline UI keeps working without it
  }
}

function renderRunEval(trace) {
  VIZ.lastColumns = trace?.columns || null;
  renderClassificationChart(VIZ.lastColumns);
  refreshEvalMetrics();
}

document.getElementById("refreshMetricsBtn")?.addEventListener("click", refreshEvalMetrics);
document.getElementById("resetMetricsBtn")?.addEventListener("click", async () => {
  await fetch("/api/metrics/clear", { method: "POST" });
  refreshEvalMetrics();
});

let vizResizeTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(vizResizeTimer);
  vizResizeTimer = setTimeout(() => {
    if (VIZ.lastSnapshot) renderLatencyChart(VIZ.lastSnapshot.runs.slice(-20));
    renderClassificationChart(VIZ.lastColumns);
    renderFidelityChart();
  }, 150);
});

renderClassificationChart(null);
renderFidelityChart();
refreshEvalMetrics();

// ======================================================================
// Guardrails: findings view + designer
// ======================================================================
const GUARD_CATEGORY_LABEL = {
  secret: "Secrets",
  prompt_injection: "Prompt injection",
  invisible_text: "Invisible text",
  exfiltration: "Exfiltration links",
  high_entropy: "High entropy",
  custom: "Custom rules"
};
const GUARD_SCOPE_LABEL = { query: "Question", data: "Data", response: "Response" };
const GUARD_ACTION_PILL = { block: "bad", redact: "warn", warn: "muted" };

function renderGuardFindings(report, blockedRequest) {
  const host = document.getElementById("guardFindings");
  const sub = document.getElementById("guardFindingsSub");
  if (!host) return;
  if (!report) {
    host.innerHTML = `<div class="viz-empty">Run a prompt to see what the guardrails caught.</div>`;
    return;
  }
  if (sub) {
    sub.textContent = report.blocked
      ? `Request blocked by "${report.blockedBy}". Nothing was cloaked or sent.`
      : `Latest run: ${report.totalFindings} finding${report.totalFindings === 1 ? "" : "s"}, ${report.redactions} redacted, ${report.warnings} warned`;
  }
  const note = modelChecksNote(report.modelChecks);
  if (!report.findings || report.findings.length === 0) {
    host.innerHTML = `<div class="viz-empty">${statusChip("good", "Clean")} No guardrail findings on the latest run.</div>${note}`;
    return;
  }
  const rows = report.findings
    .slice(0, 60)
    .map((f) => {
      const where =
        f.scope === "data"
          ? `${escapeHtml(f.sheet || "")} row ${Number(f.row) + 1} · ${escapeHtml(f.column || "")}`
          : GUARD_SCOPE_LABEL[f.scope] || f.scope;
      const detail = f.score !== undefined && f.score !== null ? `${escapeHtml(f.preview)} (score ${f.score})` : escapeHtml(f.preview);
      return `<tr><td>${escapeHtml(f.ruleName)}</td><td>${escapeHtml(GUARD_CATEGORY_LABEL[f.category] || f.category)}</td><td>${where}</td><td><span class="pill ${GUARD_ACTION_PILL[f.action] || "muted"}">${escapeHtml(f.action)}</span></td><td class="guard-preview">${detail}</td></tr>`;
    })
    .join("");
  const more = report.totalFindings > 60 ? `<div class="subtitle" style="margin-top:4px;">Showing 60 of ${report.totalFindings}.</div>` : "";
  host.innerHTML = `<div class="table-wrap" style="max-height:240px;margin-top:0;"><table class="data-table compact"><thead><tr><th>Rule</th><th>Category</th><th>Where</th><th>Action</th><th>Detail</th></tr></thead><tbody>${rows}</tbody></table></div>${more}${note}`;
  if (blockedRequest) host.insertAdjacentHTML("afterbegin", `<div class="guard-blocked">${statusChip("critical", "Blocked")} ${escapeHtml(report.blockedBy || "")}</div>`);
}

function renderGuardCategoryChart(byCategory) {
  const host = document.getElementById("guardCatPlot");
  if (!host) return;
  host.innerHTML = "";
  const entries = Object.entries(byCategory || {}).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  if (entries.length === 0) {
    host.innerHTML = `<div class="viz-empty">No findings this session.</div>`;
    return;
  }
  const W = Math.max(260, host.clientWidth || 420);
  const rowH = 24;
  const labelW = Math.min(140, Math.round(W * 0.34));
  const m = { top: 4, right: 40, bottom: 20, left: labelW };
  const iw = W - m.left - m.right;
  const H = m.top + entries.length * rowH + m.bottom;
  const ticks = niceTicks(Math.max(...entries.map((e) => e[1])), 3);
  const xMax = ticks[ticks.length - 1] || 1;
  const x = (v) => m.left + (v / xMax) * iw;
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, height: H, role: "img", "aria-label": "Guardrail findings by category" });
  for (const t of ticks) {
    svg.appendChild(svgEl("line", { x1: x(t), x2: x(t), y1: m.top, y2: H - m.bottom, stroke: t === 0 ? "var(--viz-axis)" : "var(--viz-grid)", "stroke-width": 1 }));
    svg.appendChild(svgEl("text", { x: x(t), y: H - 6, "text-anchor": "middle", "font-size": 10, fill: "var(--muted)" }, fmtTick(t)));
  }
  entries.forEach(([cat, n], i) => {
    const yTop = m.top + i * rowH;
    const barH = 12;
    const by = yTop + (rowH - barH) / 2;
    svg.appendChild(svgEl("text", { x: m.left - 8, y: by + 9.5, "text-anchor": "end", "font-size": 11, fill: "var(--text)" }, GUARD_CATEGORY_LABEL[cat] || cat));
    const w = x(n) - m.left;
    if (w > 0.5) svg.appendChild(svgEl("path", { d: barPath(m.left, by, w, barH, true, "right"), fill: "var(--series-1)" }));
    svg.appendChild(svgEl("text", { x: m.left + w + 5, y: by + 9.5, "font-size": 10.5, fill: "var(--text-secondary)" }, n.toLocaleString()));
  });
  host.appendChild(svg);
}

// ---------- designer ----------
const guardState = { saved: [], draft: [], mineSaved: [], mineDraft: [], canEdit: false, detectors: {}, persisted: false, modelStatus: null };

function guardModelControls(r, i, list = "org", dis = "") {
  const st = guardState.modelStatus;
  const models = st?.models || [];
  const current = r.model || "";
  const label = (m) => `${m.id}${m.loaded === true ? " (loaded)" : ""}`;
  const known = models.some((m) => m.id === current);
  const options = [
    `<option value=""${current ? "" : " selected"}>Default · ${escapeHtml(st?.defaultModel || "server setting")}</option>`,
    ...models.map((m) => `<option value="${escapeHtml(m.id)}"${m.id === current ? " selected" : ""}>${escapeHtml(label(m))}</option>`),
    current && !known ? `<option value="${escapeHtml(current)}" selected>${escapeHtml(current)} (not found)</option>` : ""
  ].join("");
  const effective = current || st?.defaultModel;
  const eff = models.find((m) => m.id === effective);
  const status = !st
    ? statusChip("muted", "Checking LM Studio…")
    : !st.reachable
    ? statusChip("critical", "LM Studio unreachable")
    : !eff
    ? statusChip("warning", "Model not downloaded")
    : eff.loaded === false
    ? statusChip("warning", "Model loads on first use (can take a minute)")
    : statusChip("good", "Model ready");
  return `<div class="guard-model">
    <select data-list="${list}" data-i="${i}" data-f="model" aria-label="Local model"${dis}>${options}</select>
    <label class="scope-chip" title="When the model can't answer: block the request (checked) or let it through on the pattern rules alone"><input type="checkbox" data-list="${list}" data-i="${i}" data-f="failClosed"${r.failClosed ? " checked" : ""}${dis} /> Block if model unavailable</label>
    ${status}
  </div>`;
}

async function loadGuardModelStatus() {
  try {
    const res = await fetch("/api/guardrails/model-status");
    guardState.modelStatus = res.ok ? await res.json() : { reachable: false, models: [] };
  } catch {
    guardState.modelStatus = { reachable: false, models: [] };
  }
  renderGuardRules();
}

function modelChecksNote(checks) {
  if (!checks || checks.length === 0) return "";
  return checks
    .map((c) => {
      if (c.skipped) return `${escapeHtml(c.ruleName)}: skipped (${escapeHtml(c.skipped)})`;
      const err = c.errors || c.error ? ` · ${statusChip("warning", "model unavailable")} ${escapeHtml(c.lastError || c.error || "")}` : "";
      const counts = c.checked !== undefined ? `checked ${c.checked}, flagged ${c.flagged}` : c.score !== undefined ? `score ${c.score}` : "not flagged";
      return `${escapeHtml(c.ruleName)} (${escapeHtml(c.model)}): ${counts}, ${c.ms} ms${err}`;
    })
    .map((line) => `<div class="guard-model-note">${line}</div>`)
    .join("");
}

function guardDirtyOrg() {
  return guardState.canEdit && JSON.stringify(guardState.saved) !== JSON.stringify(guardState.draft);
}
function guardDirtyMine() {
  return JSON.stringify(guardState.mineSaved) !== JSON.stringify(guardState.mineDraft);
}
function guardDirty() {
  return guardDirtyOrg() || guardDirtyMine();
}

function setGuardStatus(msg, kind = "") {
  const el = document.getElementById("guardStatus");
  if (!el) return;
  el.className = `guard-status ${kind}`;
  el.textContent = msg || (guardDirty() ? "Unsaved changes. Save to apply them to the pipeline." : "");
}

function optionList(values, current, labels = {}) {
  return values.map((v) => `<option value="${v}"${v === current ? " selected" : ""}>${escapeHtml(labels[v] || v[0].toUpperCase() + v.slice(1))}</option>`).join("");
}

function guardRuleCard(r, i, list, editable) {
  const dis = editable ? "" : " disabled";
  const at = `data-list="${list}" data-i="${i}"`;
  const isBuiltin = r.kind === "builtin";
  const det = isBuiltin ? guardState.detectors[r.detector] : null;
  const meta = isBuiltin
    ? `Built-in · ${escapeHtml(det?.description || r.detector)}`
    : r.kind === "keyword"
    ? `Keywords · ${escapeHtml((r.keywords || []).slice(0, 4).join(", "))}${(r.keywords || []).length > 4 ? ` +${r.keywords.length - 4}` : ""}`
    : `Regex · <code>${escapeHtml(r.pattern || "")}</code>`;
  const isModel = r.detector === "llm_injection";
  // The local model reads raw text before cloaking; replies stay with the pattern rules
  const scopes = (isModel ? ["query", "data"] : ["query", "data", "response"])
    .map((s) => `<label class="scope-chip"><input type="checkbox" ${at} data-scope="${s}"${r.scopes.includes(s) ? " checked" : ""}${dis} /> ${GUARD_SCOPE_LABEL[s]}</label>`)
    .join("");
  const threshold =
    r.detector === "prompt_injection" || isModel
      ? `<label class="guard-threshold" title="Injection score at which this rule fires">Threshold <input type="number" min="0.3" max="0.99" step="0.05" value="${r.threshold ?? 0.7}" ${at} data-f="threshold"${dis} /></label>`
      : "";
  const modelControls = isModel ? guardModelControls(r, i, list, dis) : "";
  return `<div class="guard-rule${r.enabled ? "" : " off"}${editable ? "" : " locked"}">
    <label class="guard-toggle" title="${editable ? "Enable or disable" : "Set by your admin"}"><input type="checkbox" ${at} data-f="enabled"${r.enabled ? " checked" : ""}${dis} aria-label="Enable ${escapeHtml(r.name)}" /></label>
    <div class="guard-main">
      <div class="guard-name">${escapeHtml(r.name)} <span class="pill ${r.severity === "critical" || r.severity === "high" ? "bad" : "muted"}">${escapeHtml(r.severity)}</span></div>
      <div class="guard-meta">${meta}</div>
      <div class="guard-controls">
        ${scopes}
        <select ${at} data-f="action" aria-label="Action"${dis}>${optionList(["block", "redact", "warn"], r.action)}</select>
        <select ${at} data-f="severity" aria-label="Severity"${dis}>${optionList(["low", "medium", "high", "critical"], r.severity)}</select>
        ${threshold}
        ${isBuiltin || !editable ? "" : `<button class="btn small danger" ${at} data-del="1" title="Delete rule">Delete</button>`}
      </div>
      ${modelControls}
    </div>
  </div>`;
}

function renderGuardRules() {
  const org = document.getElementById("guardRuleList");
  const mine = document.getElementById("guardMineList");
  if (!org) return;
  org.innerHTML = guardState.draft.map((r, i) => guardRuleCard(r, i, "org", guardState.canEdit)).join("");
  if (mine) {
    mine.innerHTML = guardState.mineDraft.length
      ? guardState.mineDraft.map((r, i) => guardRuleCard(r, i, "mine", true)).join("")
      : `<div class="viz-empty">No personal rules yet. Add one below, for example your own project codenames.</div>`;
  }
  setGuardStatus();
}

function guardList(el) {
  return el.dataset.list === "mine" ? guardState.mineDraft : guardState.draft;
}

for (const id of ["guardRuleList", "guardMineList"]) {
  document.getElementById(id)?.addEventListener("change", (e) => {
    const el = e.target;
    const rule = guardList(el)[Number(el.dataset.i)];
    if (!rule) return;
    if (el.dataset.scope) {
      const set = new Set(rule.scopes);
      if (el.checked) set.add(el.dataset.scope);
      else set.delete(el.dataset.scope);
      rule.scopes = ["query", "data", "response"].filter((s) => set.has(s));
    } else if (el.dataset.f === "enabled") {
      rule.enabled = el.checked;
    } else if (el.dataset.f === "threshold") {
      rule.threshold = Number(el.value);
    } else if (el.dataset.f === "failClosed") {
      rule.failClosed = el.checked;
    } else if (el.dataset.f) {
      rule[el.dataset.f] = el.value;
    }
    renderGuardRules();
  });
  document.getElementById(id)?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-del]");
    if (!btn) return;
    guardList(btn).splice(Number(btn.dataset.i), 1);
    renderGuardRules();
  });
}

document.getElementById("grKind")?.addEventListener("change", (e) => {
  const regex = e.target.value === "regex";
  document.getElementById("grKeywords").style.display = regex ? "none" : "";
  document.getElementById("grPattern").style.display = regex ? "" : "none";
  const label = document.getElementById("grPatternLabel");
  label.textContent = regex ? "Regex pattern (JavaScript syntax, no nested quantifiers)" : "Keywords, one per line";
  label.setAttribute("for", regex ? "grPattern" : "grKeywords");
});

document.getElementById("grAddBtn")?.addEventListener("click", async () => {
  const err = document.getElementById("grAddError");
  err.textContent = "";
  const kind = document.getElementById("grKind").value;
  const rule = {
    name: document.getElementById("grName").value.trim(),
    enabled: true,
    kind,
    scopes: [...document.querySelectorAll(".grScope:checked")].map((c) => c.value),
    action: document.getElementById("grAction").value,
    severity: document.getElementById("grSeverity").value,
    wholeWord: document.getElementById("grWholeWord").checked,
    caseSensitive: document.getElementById("grCase").checked,
    message: document.getElementById("grMessage").value.trim() || undefined
  };
  if (kind === "keyword") rule.keywords = document.getElementById("grKeywords").value.split("\n").map((s) => s.trim()).filter(Boolean);
  else rule.pattern = document.getElementById("grPattern").value;
  const toOrg = guardState.canEdit && document.getElementById("grTarget")?.value === "org";
  // Server-side validation via a dry run with the candidate draft (same rules as Save)
  const res = await fetch("/api/guardrails/test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(toOrg ? { text: "", scope: "query", rules: [...guardState.draft, rule] } : { text: "", scope: "query", userRules: [...guardState.mineDraft, rule] })
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    err.textContent = (data.errors || [data.error || "Invalid rule"]).join(" ");
    return;
  }
  (toOrg ? guardState.draft : guardState.mineDraft).push(rule);
  document.getElementById("grName").value = "";
  document.getElementById("grKeywords").value = "";
  document.getElementById("grPattern").value = "";
  document.getElementById("grMessage").value = "";
  renderGuardRules();
});

async function loadGuardrails() {
  try {
    const res = await fetch("/api/guardrails");
    if (!res.ok) return;
    const data = await res.json();
    guardState.saved = structuredClone(data.rules);
    guardState.draft = structuredClone(data.rules);
    guardState.mineSaved = structuredClone(data.userRules || []);
    guardState.mineDraft = structuredClone(data.userRules || []);
    guardState.canEdit = !!data.canEditGlobal;
    guardState.detectors = data.detectors || {};
    guardState.persisted = !!data.persisted;
    const badge = document.getElementById("guardPersistBadge");
    if (badge) {
      badge.textContent = data.persisted ? "Rules: saved to disk" : "Rules: memory only";
      badge.className = `badge ${data.persisted ? "ok" : "muted"}`;
      badge.title = data.persisted ? "Persisted next to the vault file" : "Set SWAPARANG_VAULT_PATH or SWAPARANG_GUARDRAILS_PATH to persist rules";
    }
    const note = document.getElementById("guardOrgNote");
    if (note) {
      note.hidden = guardState.canEdit;
      note.textContent = "Set by your admin. They always apply; you can add stricter rules of your own below.";
    }
    document.getElementById("guardResetBtn").hidden = !guardState.canEdit;
    const target = document.getElementById("grTargetWrap");
    if (target) target.hidden = !guardState.canEdit;
    renderGuardRules();
    loadGuardModelStatus();
    if (data.documents) loadDocuments(data.documents);
  } catch {
    // designer is optional; the pipeline keeps its last saved rules
  }
}

document.getElementById("guardSaveBtn")?.addEventListener("click", async () => {
  const saved = [];
  if (guardDirtyOrg()) {
    const res = await fetch("/api/guardrails", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ rules: guardState.draft }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return setGuardStatus((data.errors || [data.error || "Save failed"]).join(" "), "error");
    guardState.saved = structuredClone(data.rules);
    guardState.draft = structuredClone(data.rules);
    saved.push(`${data.rules.filter((r) => r.enabled).length} active organisation rules`);
  }
  if (guardDirtyMine()) {
    const res = await fetch("/api/guardrails/mine", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ rules: guardState.mineDraft }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return setGuardStatus((data.errors || [data.error || "Save failed"]).join(" "), "error");
    guardState.mineSaved = structuredClone(data.userRules);
    guardState.mineDraft = structuredClone(data.userRules);
    saved.push(`${data.userRules.length} personal rule${data.userRules.length === 1 ? "" : "s"}`);
  }
  renderGuardRules();
  setGuardStatus(saved.length ? `Saved ${saved.join(" and ")}${guardState.persisted ? " to disk" : " (memory only)"}.` : "Nothing to save.", "ok");
});

document.getElementById("guardDiscardBtn")?.addEventListener("click", () => {
  guardState.draft = structuredClone(guardState.saved);
  guardState.mineDraft = structuredClone(guardState.mineSaved);
  renderGuardRules();
});

document.getElementById("guardResetBtn")?.addEventListener("click", async () => {
  if (!window.confirm("Reset the organisation rules to the defaults? Organisation custom rules will be deleted. Users' personal rules are kept.")) return;
  const res = await fetch("/api/guardrails/reset", { method: "POST" });
  if (res.ok) {
    await loadGuardrails();
    setGuardStatus("Organisation rules reset to defaults.", "ok");
  }
});

document.getElementById("guardTestBtn")?.addEventListener("click", async () => {
  const out = document.getElementById("guardTestResult");
  const res = await fetch("/api/guardrails/test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      text: document.getElementById("guardTestInput").value,
      scope: document.getElementById("guardTestScope").value,
      ...(guardState.canEdit ? { rules: guardState.draft } : {}),
      userRules: guardState.mineDraft
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    out.innerHTML = `<div class="guard-error">${escapeHtml((data.errors || [data.error || "Test failed"]).join(" "))}</div>`;
    return;
  }
  const verdict = data.blocked
    ? statusChip("critical", `Blocked by ${data.blockedBy}`)
    : data.findings.length
    ? statusChip("warning", `${data.findings.length} finding${data.findings.length === 1 ? "" : "s"}`)
    : statusChip("good", "Clean");
  const list = data.findings
    .map((f) => `<li><strong>${escapeHtml(f.ruleName)}</strong> · ${escapeHtml(f.action)} · ${escapeHtml(f.preview)}${f.score !== undefined && f.score !== null ? ` (score ${f.score})` : ""}</li>`)
    .join("");
  out.innerHTML = `<div class="guard-verdict">${verdict}</div>${list ? `<ul class="guard-findings">${list}</ul>` : ""}${modelChecksNote(data.modelChecks)}<label class="field-label">Text after guardrails</label><pre class="code-box">${escapeHtml(data.blocked ? "(request would be blocked)" : data.text)}</pre>`;
});

window.addEventListener("resize", () => {
  clearTimeout(vizResizeTimer);
  vizResizeTimer = setTimeout(() => renderGuardCategoryChart(VIZ.lastSnapshot?.guardrails?.findingsByCategory), 160);
});

// ======================================================================
// Accounts: sign-in, users (admin), password
// ======================================================================
var AUTH = { user: null, mode: "login" };

function showAuth(mode, hint = "") {
  AUTH.mode = mode;
  const overlay = document.getElementById("authOverlay");
  if (!overlay || !overlay.hidden) return;
  const setup = mode === "setup";
  const change = mode === "change"; // signed in with a temporary password: choose your own
  document.getElementById("authTitle").textContent = setup ? "Create the admin account" : change ? "Choose your password" : "Sign in";
  document.getElementById("authHint").textContent =
    hint || (setup ? "First run: this account manages users and the organisation guardrails." : "This workbench holds the de-anonymisation vault, so it needs an account.");
  document.getElementById("authConfirmWrap").hidden = !setup && !change;
  document.getElementById("authPass").autocomplete = setup || change ? "new-password" : "current-password";
  document.getElementById("authPassLabel").textContent = change ? "New password (at least 10 characters)" : "Password";
  document.getElementById("authSubmit").textContent = setup ? "Create admin and sign in" : change ? "Save and continue" : "Sign in";
  document.getElementById("authSignOut").hidden = !change;
  if (change) {
    // shown, so a password manager saves the new password under the right name
    const name = document.getElementById("authUser");
    name.value = AUTH.user.username;
    name.readOnly = true;
    document.getElementById("authSsoWrap").hidden = true;
  }
  document.getElementById("authError").textContent = "";
  overlay.hidden = false;
  document.getElementById(change ? "authPass" : "authUser").focus();
}

document.getElementById("authForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const err = document.getElementById("authError");
  const username = document.getElementById("authUser").value.trim();
  const password = document.getElementById("authPass").value;
  const change = AUTH.mode === "change";
  if ((AUTH.mode === "setup" || change) && password !== document.getElementById("authPass2").value) {
    err.textContent = "Passwords don't match.";
    return;
  }
  const btn = document.getElementById("authSubmit");
  const codeWrap = document.getElementById("authCodeWrap");
  const codeBox = document.getElementById("authCode");
  btn.disabled = true;
  try {
    const res = await fetch(change ? "/api/auth/password" : AUTH.mode === "setup" ? "/api/auth/setup" : "/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(change ? { next: password } : { username, password, ...(codeWrap.hidden ? {} : { code: codeBox.value }) })
    });
    const data = await res.json().catch(() => ({}));
    if (data.needsCode) {
      // the password was right: ask for the second step, and say so only as an error once a code was tried
      const first = codeWrap.hidden;
      codeWrap.hidden = false;
      document.getElementById("authTitle").textContent = "Enter your code";
      err.textContent = first ? "" : data.error;
      codeBox.value = "";
      codeBox.focus();
      return;
    }
    if (!res.ok) {
      err.textContent = data.error || (change ? "Couldn't save the password. Try again." : "Sign-in failed.");
      return;
    }
    window.location.reload(); // reload so every panel loads as this user
  } finally {
    btn.disabled = false;
  }
});

// another name or password starts over: the code belongs to the one typed before
for (const id of ["authUser", "authPass"]) {
  document.getElementById(id)?.addEventListener("input", () => {
    const wrap = document.getElementById("authCodeWrap");
    if (wrap.hidden) return;
    wrap.hidden = true;
    document.getElementById("authCode").value = "";
    document.getElementById("authTitle").textContent = "Sign in";
    document.getElementById("authError").textContent = "";
  });
}

for (const id of ["logoutBtn", "authSignOut"]) {
  document.getElementById(id)?.addEventListener("click", async () => {
    await fetch("/api/auth/logout", { method: "POST" });
    window.location.reload();
  });
}

// ---------- Your words (plain rules for non-technical users) ----------
const words = { canEdit: false, savedText: "" };
const wordsEl = (id) => document.getElementById(id);
const wordsFields = () => ({
  hide: wordsEl("wordsHide").value,
  keep: wordsEl("wordsKeep").value,
  block: wordsEl("wordsBlock").value,
  guidance: wordsEl("wordsNotes").value,
  health: wordsEl("wordsHealth").value
});
const wordsSnapshot = () => JSON.stringify(wordsFields());

function setWordsStatus(msg, kind = "") {
  const el = wordsEl("wordsStatus");
  if (!el) return;
  el.textContent = msg;
  el.className = `guard-status${kind ? ` ${kind}` : ""}`;
}

function renderWords(data) {
  wordsEl("wordsHide").value = (data.hide || []).join("\n");
  wordsEl("wordsKeep").value = (data.keep || []).join("\n");
  wordsEl("wordsBlock").value = (data.block || []).join("\n");
  wordsEl("wordsNotes").value = data.guidance || "";
  wordsEl("wordsHealth").value = data.health || "hide";
  words.canEdit = !!data.canEdit;
  words.savedText = wordsSnapshot();
  for (const id of ["wordsHide", "wordsKeep", "wordsBlock", "wordsNotes"]) wordsEl(id).readOnly = !words.canEdit;
  // one choice for everyone on this server, so a guest can only see it
  wordsEl("wordsHealth").disabled = !words.canEdit || !!data.guest;
  wordsEl("wordsSaveBtn").hidden = !words.canEdit;
  wordsEl("wordsUploadLabel").hidden = !words.canEdit;
  wordsEl("wordsLocked").hidden = words.canEdit;
  const nHide = (data.hide || []).length;
  const nBlock = (data.block || []).length;
  const badge = wordsEl("wordsBadge");
  const parts = [nHide && `${nHide} hidden`, nBlock && `${nBlock} on stop list`].filter(Boolean);
  badge.textContent = parts.length ? parts.join(" · ") : "Nothing set yet";
  badge.className = `badge ${parts.length ? "ok" : "muted"}`;
  const notes = [];
  if (data.savedTo === "memory") notes.push("Changes last until Swaparang restarts. Use “Download as file” to keep a copy.");
  if (!data.checker && data.guidance) notes.push("Notes for the checker are saved but not used: no local checker model is switched on.");
  setWordsStatus(notes.join(" "));
}

async function loadWords() {
  if (!wordsEl("wordsCard")) return;
  try {
    const res = await fetch("/api/rules");
    if (!res.ok) {
      wordsEl("wordsCard").hidden = true;
      return;
    }
    wordsEl("wordsCard").hidden = false;
    renderWords(await res.json());
  } catch {
    wordsEl("wordsCard").hidden = true;
  }
}

async function saveWords(body, doneMsg) {
  setWordsStatus("Saving…");
  const res = await fetch("/api/rules", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return setWordsStatus(data.error || "Couldn't save. Please try again.", "error");
  renderWords(data);
  setWordsStatus(`${doneMsg} Swaparang uses them from now on.${data.savedTo === "memory" ? " (Until Swaparang restarts.)" : ""}`, "ok");
}

wordsEl("wordsSaveBtn")?.addEventListener("click", () => saveWords(wordsFields(), "Saved."));

wordsEl("wordsDownloadBtn")?.addEventListener("click", () => {
  if (wordsSnapshot() !== words.savedText) setWordsStatus("The file has your saved words. Press Save first to include your latest changes.");
  window.location.href = "/api/rules/file";
});

wordsEl("wordsUpload")?.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!file) return;
  if (file.size > 512 * 1024) return setWordsStatus("That file is too big for a words list.", "error");
  if (wordsSnapshot() !== words.savedText && !window.confirm("Loading a file replaces the words in the boxes. Continue?")) return;
  await saveWords({ file: await file.text(), fileName: file.name }, `Loaded ${file.name}.`);
});

async function tryWords() {
  const out = wordsEl("wordsTryResult");
  const text = wordsEl("wordsTryInput").value;
  if (!text.trim()) {
    out.innerHTML = `<div class="note">Type a message first.</div>`;
    return;
  }
  out.innerHTML = `<div class="note">Checking…</div>`;
  const res = await fetch("/api/rules/try", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text, ...(words.canEdit ? { draft: wordsFields() } : {}) })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    out.innerHTML = `<div class="blocked">${escapeHtml(data.error || "Couldn't check that message.")}</div>`;
    return;
  }
  if (data.blocked) {
    out.innerHTML = data.rule
      ? `<div class="blocked">Not sent. Blocked by guardrail “${escapeHtml(data.rule)}”${data.message ? `: ${escapeHtml(data.message)}` : "."}</div>`
      : `<div class="blocked">Not sent. This message contains “${escapeHtml(data.word)}”, which is on your stop list.</div>`;
    return;
  }
  const hidden = data.hidden
    ? `${data.hidden} thing${data.hidden === 1 ? " was" : "s were"} swapped for stand-ins. The real words come back in the answer.`
    : "Nothing was hidden in this message.";
  const removed = data.redacted ? ` ${data.redacted} thing${data.redacted === 1 ? " was" : "s were"} removed by guardrails and won't come back.` : "";
  const unsaved = words.canEdit && wordsSnapshot() !== words.savedText ? " This uses the boxes as typed: press Save to keep them." : "";
  out.innerHTML = `<div>The AI will receive:</div><div class="sees">${escapeHtml(data.aiSees)}</div><div class="note">${hidden}${removed}${unsaved}</div>`;
}

wordsEl("wordsTryBtn")?.addEventListener("click", tryWords);
wordsEl("wordsTryInput")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") tryWords();
});

function renderAccount(user) {
  const chip = document.getElementById("userChip");
  const out = document.getElementById("logoutBtn");
  if (chip) {
    chip.hidden = !user || user.id === "local";
    chip.textContent = user ? `${user.username} · ${user.role}` : "";
    chip.className = `badge ${user?.role === "admin" ? "ok" : "muted"}`;
  }
  if (out) out.hidden = !user || user.id === "local";
  const isAdmin = user?.role === "admin";
  renderTwoStep();
  document.getElementById("clearVaultBtn").hidden = !user; // clears only this account's own vault
  const card = document.getElementById("accountCard");
  if (card) card.hidden = !user || user.id === "local";
  for (const id of ["navAccount", "navAccountGroup"]) {
    const el = document.getElementById(id);
    if (el) el.hidden = !user || user.id === "local";
  }
  document.dispatchEvent(new CustomEvent("swaparang:user", { detail: user }));
  const admin = document.getElementById("usersAdmin");
  if (admin) admin.hidden = !isAdmin;
  if (isAdmin) {
    loadUsers();
    loadAccessRequests();
  }
  loadWords();
}

async function loadUsers() {
  const host = document.getElementById("userList");
  if (!host) return;
  const res = await fetch("/api/users");
  if (!res.ok) return;
  const data = await res.json();
  const badge = document.getElementById("usersPersistBadge");
  if (badge) {
    badge.textContent = data.persisted ? "Users: saved to disk" : "Users: memory only";
    badge.className = `badge ${data.persisted ? "ok" : "muted"}`;
  }
  const PROVIDER = { google: "Google", github: "GitHub", oidc: "SSO" };
  const usageCell = (u) => {
    const calls = u.usage?.calls ?? 0;
    if (!u.monthlyLimit) return `${calls.toLocaleString()}<div class="cell-sub">no limit</div>`;
    const pct = Math.min(100, Math.round((calls / u.monthlyLimit) * 100));
    return `${calls.toLocaleString()} / ${u.monthlyLimit.toLocaleString()}<div class="cell-sub${pct >= 100 ? " text-bad" : ""}">${pct}% used</div>`;
  };
  host.innerHTML = `<div class="table-wrap" style="margin-top:0;"><table class="data-table compact"><thead><tr><th>User</th><th>Role</th><th class="num">Calls this month</th><th>Created</th><th></th></tr></thead><tbody>${data.users
    .map((u) => {
      const self = u.id === AUTH.user?.id;
      const via = u.sso ? PROVIDER[u.sso.provider] || "SSO" : "";
      return `<tr${u.disabled ? ' class="row-off"' : ""}><td>${escapeHtml(u.username)}${self ? " (you)" : ""}${via ? ` <span class="pill muted" title="${escapeHtml(u.sso.email || "Signs in through " + via)}">${escapeHtml(via)}</span>` : ""}${u.mustChangePassword ? ' <span class="pill muted" title="Hasn\'t chosen their own password yet">temporary password</span>' : ""}${u.twoStep ? ' <span class="pill muted" title="Signing in needs a code as well as the password">second step on</span>' : ""}${u.disabled ? ' <span class="pill bad">off</span>' : ""}${u.sso?.email ? `<div class="cell-sub">${escapeHtml(u.sso.email)}</div>` : ""}</td><td><span class="pill ${u.role === "admin" ? "bad" : "muted"}">${escapeHtml(u.role)}</span></td><td class="num">${usageCell(u)}</td><td>${escapeHtml(u.createdAt.slice(0, 10))}</td><td class="user-actions">${
        `<button class="btn small" data-limit="${escapeHtml(u.id)}" data-name="${escapeHtml(u.username)}" data-current="${u.monthlyLimit || 0}">Limit</button> ` +
        `<button class="btn small" data-resetvault="${escapeHtml(u.id)}" data-name="${escapeHtml(u.username)}">Reset vault</button> ` +
        (self
          ? ""
          : `<button class="btn small" data-toggleoff="${escapeHtml(u.id)}" data-name="${escapeHtml(u.username)}" data-off="${u.disabled ? "1" : ""}">${u.disabled ? "Turn on" : "Turn off"}</button> ` +
            (u.sso ? "" : `<button class="btn small" data-reset="${escapeHtml(u.id)}" data-name="${escapeHtml(u.username)}">Reset password</button> `) +
            (u.twoStep ? `<button class="btn small" data-twostepoff="${escapeHtml(u.id)}" data-name="${escapeHtml(u.username)}">Turn off second step</button> ` : "") +
            `<button class="btn small danger" data-deluser="${escapeHtml(u.id)}" data-name="${escapeHtml(u.username)}">Delete</button>`)
      }</td></tr>`;
    })
    .join("")}</tbody></table></div>${data.signup ? `<div class="cell-sub" style="margin-top:8px;">New sign-ups: ${escapeHtml(data.signup)}${data.defaultMonthlyLimit ? `, ${data.defaultMonthlyLimit.toLocaleString()} calls a month each` : ", no monthly limit"}.</div>` : ""}`;
}

// ---------- Requests for access from the public front page ----------
const ACCESS = { answering: null }; // the request the Add user form is being filled in for

async function loadAccessRequests() {
  const box = document.getElementById("accessRequests");
  const res = await fetch("/api/access-requests").catch(() => null);
  if (!box || !res?.ok) return;
  const { enabled, requests } = await res.json();
  box.hidden = !enabled;
  if (!enabled) return;
  box.innerHTML = `<h3 style="margin:18px 0 8px;">Requests for access (${requests.length})</h3>${
    requests.length
      ? `<div class="table-wrap" style="margin-top:0;"><table class="data-table compact"><thead><tr><th>Email</th><th>What for</th><th>Asked</th><th></th></tr></thead><tbody>${requests
          .map(
            (r) =>
              `<tr><td>${escapeHtml(r.email)}</td><td style="white-space:pre-wrap;overflow-wrap:anywhere;min-width:180px;">${escapeHtml(r.note || "No note")}</td><td>${escapeHtml(r.at.slice(0, 10))}</td><td class="user-actions"><button class="btn small primary" data-req-add="${escapeHtml(r.id)}" data-email="${escapeHtml(r.email)}">Create account</button> <button class="btn small" data-req-del="${escapeHtml(r.id)}" data-email="${escapeHtml(r.email)}">Dismiss</button></td></tr>`
          )
          .join("")}</tbody></table></div><div class="cell-sub" style="margin:8px 0 18px;">Nothing is emailed for you: send the username and temporary password yourself; they choose their own when they first sign in. Requests are deleted once answered, or after 90 days.</div>`
      : `<div class="cell-sub" style="margin-bottom:18px;">No one is waiting.</div>`
  }`;
}

// closing the form means this account isn't being made after all
document.getElementById("addUserBox")?.addEventListener("toggle", (e) => {
  if (e.target.open || !ACCESS.answering) return;
  ACCESS.answering = null;
  document.getElementById("userStatus").textContent = "";
  const pass = document.getElementById("newUserPass");
  pass.value = "";
  pass.type = "password";
});

/** a temporary password that is easy to read out: no 0/O or 1/l/I */
function tempPassword() {
  const chars = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 55 characters
  let out = "";
  while (out.length < 16) for (const b of crypto.getRandomValues(new Uint8Array(24))) if (b < 220 && out.length < 16) out += chars[b % 55];
  return out;
}

document.getElementById("accessRequests")?.addEventListener("click", async (e) => {
  const add = e.target.closest("[data-req-add]");
  const del = e.target.closest("[data-req-del]");
  const status = document.getElementById("userStatus");
  if (add) {
    ACCESS.answering = { id: add.dataset.reqAdd, email: add.dataset.email };
    const name = add.dataset.email.split("@")[0].replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 32);
    document.getElementById("newUserName").value = name.length < 3 ? `${name}-user` : name;
    const pass = document.getElementById("newUserPass");
    pass.type = "text"; // shown so it can be copied; hidden again once the account is made
    pass.value = tempPassword();
    document.getElementById("newUserRole").value = "user";
    document.getElementById("addUserBox").open = true;
    status.textContent = `Account for ${add.dataset.email}: check the username, copy the password, then click Add user.`;
    document.getElementById("newUserName").focus();
  } else if (del) {
    if (!window.confirm(`Dismiss the request from ${del.dataset.email}? It is deleted, and they aren't told.`)) return;
    const res = await fetch(`/api/access-requests/${encodeURIComponent(del.dataset.reqDel)}`, { method: "DELETE" });
    status.textContent = res.ok ? "Request dismissed." : "That request is gone already.";
    loadAccessRequests();
  }
});

document.getElementById("userList")?.addEventListener("click", async (e) => {
  const limitBtn = e.target.closest("[data-limit]");
  const offBtn = e.target.closest("[data-toggleoff]");
  if (limitBtn || offBtn) {
    const st = document.getElementById("userStatus");
    try {
      let r;
      if (limitBtn) {
        const v = window.prompt(`Monthly call limit for ${limitBtn.dataset.name} (chat + MCP, across all their keys). 0 = no limit.`, limitBtn.dataset.current || "0");
        if (v === null) return;
        r = await fetch(`/api/users/${encodeURIComponent(limitBtn.dataset.limit)}/limit`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ monthlyLimit: Number(v.trim()) }) });
      } else {
        const turnOff = !offBtn.dataset.off;
        if (turnOff && !window.confirm(`Turn off ${offBtn.dataset.name}? They are signed out, can't sign in, and their keys stop working until you turn them on again.`)) return;
        r = await fetch(`/api/users/${encodeURIComponent(offBtn.dataset.toggleoff)}/disabled`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ disabled: turnOff }) });
      }
      const j = await r.json().catch(() => ({}));
      if (st) st.textContent = r.ok ? "Saved." : j.error || "Failed.";
    } catch (err) {
      if (st) st.textContent = err.message;
    }
    loadUsers();
    return;
  }
  const del = e.target.closest("[data-deluser]");
  const reset = e.target.closest("[data-reset]");
  const resetVault = e.target.closest("[data-resetvault]");
  const status = document.getElementById("userStatus");
  const stepOff = e.target.closest("[data-twostepoff]");
  if (stepOff) {
    if (!window.confirm(`Turn off the second step for ${stepOff.dataset.name}? Only do this if you're sure it's them asking, for example after they lost their phone. They're signed out, and their password alone will be enough until they set it up again.`)) return;
    const res = await fetch(`/api/users/${encodeURIComponent(stepOff.dataset.twostepoff)}/two-step/off`, { method: "POST" });
    const data = await res.json().catch(() => ({}));
    status.textContent = res.ok ? `Second step turned off for ${stepOff.dataset.name}.` : data.error || "That didn't work.";
    loadUsers();
    return;
  }
  if (resetVault) {
    if (!window.confirm(`Reset the gateway and MCP vault for ${resetVault.dataset.name}? Fakes it handed out before can no longer be turned back into real values. Keys, files and settings are kept. This can't be undone.`)) return;
    const res = await fetch(`/api/users/${encodeURIComponent(resetVault.dataset.resetvault)}/vault/reset`, { method: "POST" });
    const data = await res.json().catch(() => ({}));
    status.textContent = res.ok ? `Vault reset for ${resetVault.dataset.name}.` : data.error || "Reset failed.";
    return;
  }
  if (del) {
    if (!window.confirm(`Delete ${del.dataset.name}? Their personal guardrail rules are deleted too. This can't be undone.`)) return;
    const res = await fetch(`/api/users/${encodeURIComponent(del.dataset.deluser)}`, { method: "DELETE" });
    const data = await res.json().catch(() => ({}));
    status.textContent = res.ok ? `Deleted ${del.dataset.name}.` : data.error || "Delete failed.";
    loadUsers();
  } else if (reset) {
    const password = window.prompt(`Temporary password for ${reset.dataset.name} (at least 10 characters). They'll be signed out, and choose their own when they sign in with it.`);
    if (!password) return;
    const res = await fetch(`/api/users/${encodeURIComponent(reset.dataset.reset)}/password`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password })
    });
    const data = await res.json().catch(() => ({}));
    status.textContent = res.ok ? `Temporary password set for ${reset.dataset.name}. Send it to them: they'll choose their own when they sign in.` : data.error || "Reset failed.";
  }
});

document.getElementById("newUserBtn")?.addEventListener("click", async () => {
  const status = document.getElementById("userStatus");
  const res = await fetch("/api/users", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      username: document.getElementById("newUserName").value.trim(),
      password: document.getElementById("newUserPass").value,
      role: document.getElementById("newUserRole").value
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    status.textContent = data.error || "Could not add the user.";
    return;
  }
  const passBox = document.getElementById("newUserPass");
  status.textContent = `Added ${data.user.username} (${data.user.role}). They'll choose their own password when they first sign in.`;
  if (ACCESS.answering) {
    const { id, email } = ACCESS.answering;
    ACCESS.answering = null;
    status.textContent = `Added ${data.user.username}. Send ${email} this username and temporary password now, it isn't shown again: ${passBox.value}`;
    await fetch(`/api/access-requests/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => {});
    loadAccessRequests();
  }
  document.getElementById("newUserName").value = "";
  passBox.value = "";
  passBox.type = "password";
  loadUsers();
});

document.getElementById("pwChangeBtn")?.addEventListener("click", async () => {
  const status = document.getElementById("pwStatus");
  const next = document.getElementById("pwNew").value;
  if (next !== document.getElementById("pwNew2").value) {
    status.textContent = "New passwords don't match.";
    return;
  }
  const res = await fetch("/api/auth/password", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ current: document.getElementById("pwCurrent").value, next })
  });
  const data = await res.json().catch(() => ({}));
  status.textContent = res.ok ? "Password changed. Other sessions were signed out." : data.error || "Could not change the password.";
  if (res.ok) for (const id of ["pwCurrent", "pwNew", "pwNew2"]) document.getElementById(id).value = "";
});

// ---------- Second step at sign-in ----------
const tsEl = (id) => document.getElementById(id);

function renderTwoStep() {
  const u = AUTH.user;
  tsEl("twoStepBox").hidden = !u || u.id === "local" || u.via === "sso";
  const on = !!u?.twoStep;
  tsEl("twoStepState").textContent = on ? "on" : "off";
  tsEl("twoStepInfo").textContent = on
    ? `Signing in needs your password and a code. Unused recovery codes: ${u.recoveryLeft}.`
    : `${u?.role === "admin" ? "Recommended for admins. " : ""}Signing in will also need a code from an app on your phone, so a stolen password alone isn't enough. Swaparang keys your apps already use keep working.`;
  tsEl("tsCodeWrap").hidden = !on;
  tsEl("tsCode").required = on;
  tsEl("tsStart").textContent = on ? "Move to a new phone" : "Set up";
  tsEl("tsStart").classList.toggle("primary", !on);
  tsEl("tsNewCodes").hidden = tsEl("tsOff").hidden = !on;
}

function showTwoStep(part) {
  for (const id of ["twoStepForm", "twoStepScan", "twoStepCodes"]) tsEl(id).hidden = id !== part;
  if (part !== "twoStepScan") {
    tsEl("tsSecret").textContent = tsEl("tsConfirm").value = "";
    tsEl("tsQr").replaceChildren();
  }
  if (part !== "twoStepCodes") tsEl("tsCodes").textContent = "";
}

async function twoStepCall(what, body) {
  const res = await fetch(`/api/auth/two-step/${what}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
  const data = (await res?.json().catch(() => null)) || {};
  tsEl("tsStatus").textContent = res?.ok ? "" : data.error || "That didn't work. Try again.";
  return { ok: !!res?.ok, data };
}

function showRecovery(codes) {
  AUTH.user.twoStep = true;
  AUTH.user.recoveryLeft = codes.length;
  renderTwoStep();
  showTwoStep("twoStepCodes");
  tsEl("tsCodes").textContent = codes.join("\n");
}

tsEl("twoStepForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const what = e.submitter?.dataset.ts || "start";
  if (what === "off" && !window.confirm("Turn off the second step? Your password alone will be enough to sign in.")) return;
  const { ok, data } = await twoStepCall(what, { password: tsEl("tsPass").value, code: tsEl("tsCode").value });
  tsEl("tsCode").value = "";
  if (!ok) return;
  tsEl("tsPass").value = "";
  if (what === "recovery") return showRecovery(data.recovery);
  if (what === "off") {
    AUTH.user.twoStep = false;
    renderTwoStep();
    tsEl("tsStatus").textContent = "The second step is off.";
    return;
  }
  showTwoStep("twoStepScan");
  const svg = tsEl("tsQr");
  svg.setAttribute("viewBox", `-4 -4 ${data.qr.size + 8} ${data.qr.size + 8}`);
  svg.setAttribute("shape-rendering", "crispEdges");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", data.qr.path);
  path.setAttribute("fill", "#000");
  svg.replaceChildren(path);
  tsEl("tsSecret").textContent = data.secret.replace(/(.{4})(?=.)/g, "$1 ");
  tsEl("tsConfirm").focus();
});

tsEl("twoStepScan")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const { ok, data } = await twoStepCall("confirm", { code: tsEl("tsConfirm").value });
  tsEl("tsConfirm").value = "";
  if (ok) {
    showRecovery(data.recovery);
    tsEl("tsStatus").textContent = "The second step is on. Other browsers signed in to this account were signed out.";
    loadUsers();
  } else if (data.restart) showTwoStep("twoStepForm");
});

tsEl("tsCancel")?.addEventListener("click", () => {
  showTwoStep("twoStepForm");
  tsEl("tsStatus").textContent = "";
});
tsEl("tsSaved")?.addEventListener("click", () => {
  showTwoStep("twoStepForm");
  tsEl("tsStatus").textContent = "";
});
tsEl("tsCopy")?.addEventListener("click", async () => {
  const done = await navigator.clipboard.writeText(tsEl("tsCodes").textContent).then(() => true, () => false);
  tsEl("tsStatus").textContent = done ? "Copied. Paste them somewhere safe." : "Couldn't copy. Select the codes and copy them.";
});

// ---------- Gateway: connections + Swaparang keys ----------
const GW = { connections: [], keys: [], baseUrl: "" };

/** "12 / 1,000" calls this month (chat + MCP), or "12" when unlimited */
function gwUsage(k) {
  const month = new Date().toISOString().slice(0, 7);
  const u = (k.usage && k.usage[month]) || { chat: 0, mcp: 0 };
  const used = (u.chat || 0) + (u.mcp || 0);
  return k.monthlyQuota ? `${used.toLocaleString()} / ${k.monthlyQuota.toLocaleString()}` : used.toLocaleString();
}
const GW_KIND_LABEL = { lmstudio: "Local model", openai: "OpenAI", anthropic: "Anthropic", custom: "Custom endpoint" };

function gwStatus(text, kind) {
  const el = document.getElementById("gwStatus");
  if (!el) return;
  el.textContent = text;
  el.className = `guard-status ${kind || ""}`;
}

async function loadMyUsage() {
  const card = document.getElementById("myUsageCard");
  if (!card) return;
  const res = await fetch("/api/me/usage").catch(() => null);
  if (!res?.ok) return void (card.hidden = true);
  const u = await res.json();
  card.hidden = false;
  document.getElementById("myUsageReset").textContent = `Resets ${u.resets}`;
  const tile = (l, v, sub) => `<div class="stat"><div class="stat-label">${escapeHtml(l)}</div><div class="stat-value">${escapeHtml(v)}</div><div class="stat-sub">${escapeHtml(sub)}</div></div>`;
  document.getElementById("myUsageKpis").innerHTML = [
    tile("Calls", u.calls.toLocaleString(), `${u.chat} chat · ${u.mcp} MCP`),
    tile("Left", u.limit ? u.left.toLocaleString() : "No limit", u.limit ? `of ${u.limit.toLocaleString()} this month` : "for this account"),
    tile("Values hidden", u.valuesHidden.toLocaleString(), "personal values swapped for stand-ins")
  ].join("");
  const wrap = document.getElementById("myUsageBarWrap");
  wrap.hidden = !u.limit;
  if (u.limit) {
    const pct = Math.min(100, (u.calls / u.limit) * 100);
    const bar = document.getElementById("myUsageBar");
    bar.style.width = `${pct}%`;
    bar.className = `usage-bar-fill${pct >= 100 ? " bad" : pct >= 80 ? " warn" : ""}`;
  }
}

async function loadGateway() {
  loadMyUsage();
  const res = await fetch("/api/gateway");
  if (!res.ok) return;
  const data = await res.json();
  Object.assign(GW, data);
  const isAdmin = AUTH.user?.role === "admin";
  document.getElementById("gwBaseUrl").textContent = data.baseUrl;
  const badge = document.getElementById("gwPersistBadge");
  badge.textContent = data.persisted ? "Saved to disk" : "Memory only";
  badge.className = `badge ${data.persisted ? "ok" : "muted"}`;
  document.getElementById("gwConnScopeWrap").hidden = !isAdmin;
  document.getElementById("gwKeyImagesWrap").hidden = !isAdmin;
  const me = AUTH.user?.id;
  const canDelete = (c) => isAdmin || c.owner === me;

  document.getElementById("gwConnList").innerHTML = data.connections.length
    ? `<div class="table-wrap" style="margin-top:0;"><table class="data-table compact"><thead><tr><th>Name</th><th>Type</th><th>Model</th><th>Key</th><th>Use</th><th></th></tr></thead><tbody>${data.connections
        .map(
          (c) =>
            `<tr><td>${escapeHtml(c.name)}</td><td>${escapeHtml(GW_KIND_LABEL[c.kind] || c.kind)}</td><td>${escapeHtml(c.defaultModel || "—")}</td><td>${c.hasApiKey ? `…${escapeHtml(c.apiKeyHint)}` : "none"}</td><td><span class="pill ${c.scope === "org" ? "bad" : "muted"}">${c.scope === "org" ? "everyone" : "personal"}</span></td><td>${
              canDelete(c) ? `<button class="btn small danger" data-delconn="${escapeHtml(c.id)}" data-name="${escapeHtml(c.name)}">Remove</button>` : ""
            }</td></tr>`
        )
        .join("")}</tbody></table></div>`
    : `<div class="subtitle">No connections yet. Add your local model, your own API key, or a custom endpoint.</div>`;

  const connName = (id) => data.connections.find((c) => c.id === id)?.name || "removed";
  document.getElementById("gwKeyList").innerHTML = data.keys.length
    ? `<div class="table-wrap" style="margin-top:0;"><table class="data-table compact"><thead><tr><th>Name</th><th>Key</th><th>Sends to</th><th class="num">This month</th><th>Last used</th><th></th></tr></thead><tbody>${data.keys
        .map(
          (k) =>
            `<tr><td>${escapeHtml(k.name)}${k.allowImages ? ' <span class="pill warn">images</span>' : ""}</td><td><code>${escapeHtml(k.prefix)}…</code></td><td>${escapeHtml(connName(k.connectionId))}</td><td class="num" title="chat requests + MCP tool calls this month">${gwUsage(k)}${isAdmin ? ` <button class="btn small" data-quota="${escapeHtml(k.id)}" data-name="${escapeHtml(k.name)}" data-current="${k.monthlyQuota || 0}">Quota</button>` : ""}</td><td>${k.lastUsedAt ? escapeHtml(k.lastUsedAt.slice(0, 16).replace("T", " ")) : "never"}</td><td><button class="btn small danger" data-revoke="${escapeHtml(k.id)}" data-name="${escapeHtml(k.name)}">Revoke</button></td></tr>`
        )
        .join("")}</tbody></table></div>`
    : `<div class="subtitle">No keys yet.</div>`;

  const sel = document.getElementById("gwKeyConn");
  const usable = data.connections.filter((c) => c.scope === "org" || c.owner === me);
  sel.innerHTML = usable.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)} (${escapeHtml(GW_KIND_LABEL[c.kind] || c.kind)})</option>`).join("");
  document.getElementById("gwKeyBtn").disabled = usable.length === 0;
}

function gwSyncKindFields() {
  const kind = document.getElementById("gwConnKind").value;
  const base = document.getElementById("gwConnBase");
  const baseLabel = document.getElementById("gwConnBaseLabel");
  const keyLabel = document.getElementById("gwConnKeyLabel");
  const placeholders = { lmstudio: "http://localhost:1234/v1", openai: "https://api.openai.com/v1", anthropic: "https://api.anthropic.com/v1", custom: "https://openrouter.ai/api/v1" };
  base.placeholder = placeholders[kind];
  baseLabel.textContent =
    kind === "custom" ? "Base URL (required)" : kind === "lmstudio" ? "Base URL (optional: blank uses the server's LM Studio)" : "Base URL (optional: blank uses the official one)";
  keyLabel.textContent = kind === "openai" || kind === "anthropic" ? "API key (required)" : "API key (optional)";
  document.getElementById("gwConnModel").placeholder =
    { lmstudio: "e.g. qwen2.5-7b-instruct", openai: "e.g. gpt-4o-mini", anthropic: "e.g. claude-sonnet-5-5", custom: "e.g. openai/gpt-4o-mini" }[kind];
}
document.getElementById("gwConnKind")?.addEventListener("change", gwSyncKindFields);
gwSyncKindFields();

document.getElementById("gwConnBtn")?.addEventListener("click", async () => {
  const keyInput = document.getElementById("gwConnKey");
  const res = await fetch("/api/gateway/connections", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      kind: document.getElementById("gwConnKind").value,
      name: document.getElementById("gwConnName").value,
      baseUrl: document.getElementById("gwConnBase").value,
      apiKey: keyInput.value,
      defaultModel: document.getElementById("gwConnModel").value,
      scope: document.getElementById("gwConnScope").value
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return gwStatus(data.error || "Could not add the connection.", "error");
  keyInput.value = "";
  for (const id of ["gwConnName", "gwConnBase", "gwConnModel"]) document.getElementById(id).value = "";
  document.getElementById("gwConnAdd").open = false;
  gwStatus(`Added connection ${data.connection.name}. Create a key for it below.`, "ok");
  document.getElementById("gwKeyAdd").open = true;
  await loadGateway();
  document.getElementById("gwKeyConn").value = data.connection.id;
});

document.getElementById("gwKeyBtn")?.addEventListener("click", async () => {
  const res = await fetch("/api/gateway/keys", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: document.getElementById("gwKeyName").value,
      connectionId: document.getElementById("gwKeyConn").value,
      rateLimit: Number(document.getElementById("gwKeyRate").value),
      monthlyQuota: document.getElementById("gwKeyQuota").value === "" ? undefined : Number(document.getElementById("gwKeyQuota").value),
      allowImages: document.getElementById("gwKeyImages").checked
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return gwStatus(data.error || "Could not create the key.", "error");
  document.getElementById("gwKeyName").value = "";
  document.getElementById("gwKeyAdd").open = false;
  document.getElementById("gwSecret").textContent = data.secret;
  document.getElementById("gwSnippet").textContent = [
    "# Python (pip install openai)",
    "from openai import OpenAI",
    `client = OpenAI(base_url="${GW.baseUrl}", api_key="<your Swaparang key>")`,
    'r = client.chat.completions.create(model="default", messages=[{"role": "user", "content": "Hello"}])',
    "print(r.choices[0].message.content)",
    "",
    "# Any other app: set the OpenAI base URL to the endpoint above and paste the key.",
    "",
    "# MCP (Claude Code, Cursor, any Streamable HTTP client):",
    `#   URL ${GW.baseUrl.replace(/\/v1$/, "")}/mcp   header Authorization: Bearer <your Swaparang key>`,
    `# Upload a file for swaparang_file: curl -H "Authorization: Bearer <key>" -F file=@data.xlsx ${GW.baseUrl}/workspace/files`
  ].join("\n");
  document.getElementById("gwSecretBox").hidden = false;
  gwStatus(`Created key ${data.key.name}.`, "ok");
  loadGateway();
});

document.getElementById("gatewayCard")?.addEventListener("click", async (e) => {
  const copy = e.target.closest("[data-copy]");
  const delConn = e.target.closest("[data-delconn]");
  const revoke = e.target.closest("[data-revoke]");
  const quota = e.target.closest("[data-quota]");
  if (quota) {
    const v = window.prompt(`Monthly calls for ${quota.dataset.name} (chat requests + MCP tool calls). 0 = unlimited.`, quota.dataset.current);
    if (v === null) return;
    const res = await fetch(`/api/gateway/keys/${encodeURIComponent(quota.dataset.quota)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ monthlyQuota: Number(v) })
    });
    const data = await res.json().catch(() => ({}));
    gwStatus(res.ok ? `Quota for ${quota.dataset.name} set to ${Number(v) ? Number(v).toLocaleString() : "unlimited"}.` : data.error || "Could not set the quota.", res.ok ? "ok" : "error");
    loadGateway();
    return;
  }
  if (copy) {
    const text = document.getElementById(copy.dataset.copy).textContent;
    try {
      await navigator.clipboard.writeText(text);
      copy.textContent = "Copied";
      setTimeout(() => (copy.textContent = "Copy"), 1200);
    } catch {
      gwStatus("Couldn't copy. Select the text and copy it yourself.", "error");
    }
  } else if (delConn) {
    if (!window.confirm(`Remove connection ${delConn.dataset.name}? Its stored API key is deleted and every Swaparang key that sends to it stops working. This can't be undone.`)) return;
    const res = await fetch(`/api/gateway/connections/${encodeURIComponent(delConn.dataset.delconn)}`, { method: "DELETE" });
    const data = await res.json().catch(() => ({}));
    gwStatus(res.ok ? `Removed ${delConn.dataset.name}.` : data.error || "Remove failed.", res.ok ? "ok" : "error");
    loadGateway();
  } else if (revoke) {
    if (!window.confirm(`Revoke key ${revoke.dataset.name}? Apps using it stop working immediately. This can't be undone.`)) return;
    const res = await fetch(`/api/gateway/keys/${encodeURIComponent(revoke.dataset.revoke)}`, { method: "DELETE" });
    const data = await res.json().catch(() => ({}));
    gwStatus(res.ok ? `Revoked ${revoke.dataset.name}.` : data.error || "Revoke failed.", res.ok ? "ok" : "error");
    document.getElementById("gwSecretBox").hidden = true;
    loadGateway();
  }
});

async function initAuth() {
  try {
    // guest.js asked once for this page load (opening a guest sandbox when signed out)
    const data = await (window.AUTH_ME || fetch("/api/auth/me").then((r) => r.json()));
    const providers = data.providers || (data.sso ? [{ id: "oidc", label: data.sso.label, start: "/api/auth/oidc/start" }] : []);
    if (providers.length) {
      // an invite link (?invite=...) is passed on to the provider sign-in, for invite-only sign-up
      const invite = new URLSearchParams(location.search).get("invite");
      document.getElementById("authSsoButtons").innerHTML = providers
        .map((p) => {
          const q = new URLSearchParams({ return: location.pathname + location.hash });
          if (invite) q.set("invite", invite);
          return `<a class="btn${providers.length === 1 ? " primary" : ""}" href="${escapeHtml(p.start)}?${q}">${escapeHtml(p.label)}</a>`;
        })
        .join("");
      document.getElementById("authSsoWrap").hidden = false;
    }
    if (data.needsSetup) return showAuth("setup");
    if (!data.user && data.guest && typeof window.enterGuestMode === "function") return window.enterGuestMode(data);
    if (!data.user) return showAuth("login", data.signInNote);
    AUTH.user = data.user;
    if (data.user.mustChangePassword) return showAuth("change", "The password you were given was temporary. Pick one only you know.");
    renderAccount(data.user);
    loadGateway();
  } catch {
    showAuth("login", "Can't reach the server.");
  }
}

renderGuardFindings(null);
initAuth();
loadGuardrails();
loadWords();

// ======================================================================
// Gateway traffic: calls apps made through /v1 (stand-in text only)
// ======================================================================
const TRAFFIC = {
  parts: [
    { key: "cloakMs", label: "Swaparang (checks + hiding)", color: "var(--series-1)" },
    { key: "providerMs", label: "AI service", color: "var(--series-2)" }
  ],
  status: {
    ok: { chip: "good", label: "Worked" },
    blocked: { chip: "warning", label: "Blocked" },
    error: { chip: "critical", label: "Failed" },
    refused: { chip: "critical", label: "Bad key" }
  },
  open: new Set(),
  timer: null,
  busy: false
};

function trafficTime(iso) {
  const d = new Date(iso);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function renderTrafficKpis(data) {
  const host = document.getElementById("trafficKpis");
  if (!host) return;
  const s = data.summary;
  if (!s.total) {
    host.innerHTML = `<div class="viz-empty">No calls yet. Send a message from your app with a Swaparang key, and it shows up here within a few seconds.</div>`;
    return;
  }
  const failed = s.errors + s.blocked + s.refused;
  const tiles = [
    { label: "Calls", value: s.total.toLocaleString(), sub: data.scope === "everyone" ? "Everyone's (you're an admin)" : "Your keys" },
    { label: "Worked", value: `${s.ok.toLocaleString()} ${failed === 0 ? statusChip("good", "All") : ""}`, sub: `${Math.round((s.ok / s.total) * 100)}% of calls` },
    {
      label: "Failed or blocked",
      value: failed === 0 ? `0` : `${failed} ${statusChip("critical", "Check")}`,
      sub: `${s.errors} failed, ${s.blocked} blocked${s.refused ? `, ${s.refused} bad key` : ""}`
    },
    { label: "Typical time", value: fmtMs(s.medianMs), sub: `Slowest 5%: ${fmtMs(s.p95Ms)}` },
    { label: "Values hidden", value: s.valuesHidden.toLocaleString(), sub: "Swapped for stand-ins before sending" }
  ];
  host.innerHTML = tiles
    .map((t) => `<div class="stat"><div class="stat-label">${escapeHtml(t.label)}</div><div class="stat-value">${t.value}</div><div class="stat-sub">${escapeHtml(t.sub)}</div></div>`)
    .join("");
}

function renderTrafficChart(calls) {
  const host = document.getElementById("trafficPlot");
  renderLegend(document.getElementById("trafficLegend"), [...TRAFFIC.parts, { label: "Failed or blocked", color: "var(--status-critical)" }]);
  if (!host) return;
  host.innerHTML = "";
  const runs = calls.slice(0, 40).reverse();
  if (!runs.length) {
    host.innerHTML = `<div class="viz-empty">Nothing to chart yet.</div>`;
    return;
  }
  const W = Math.max(260, host.clientWidth || 480);
  const H = 170;
  const m = { top: 10, right: 6, bottom: 22, left: 48 };
  const iw = W - m.left - m.right;
  const ih = H - m.top - m.bottom;
  const ticks = niceTicks(Math.max(...runs.map((r) => r.ms)));
  const yMax = ticks[ticks.length - 1] || 1;
  const y = (v) => m.top + ih - (v / yMax) * ih;
  const band = iw / Math.max(runs.length, 10);
  const barW = Math.min(22, Math.max(4, band * 0.62));
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, height: H, role: "img", "aria-label": "Time per gateway call" });
  for (const t of ticks) {
    svg.appendChild(svgEl("line", { x1: m.left, x2: W - m.right, y1: y(t), y2: y(t), stroke: t === 0 ? "var(--viz-axis)" : "var(--viz-grid)", "stroke-width": 1 }));
    svg.appendChild(svgEl("text", { x: m.left - 6, y: y(t) + 3.5, "text-anchor": "end", "font-size": 10, fill: "var(--muted)" }, t >= 1000 ? `${(t / 1000).toLocaleString()} s` : `${t} ms`));
  }
  runs.forEach((r, i) => {
    const x = m.left + band * i + (band - barW) / 2;
    const g = svgEl("g");
    const bandRect = svgEl("rect", { x: m.left + band * i, y: m.top, width: band, height: ih, class: "hover-band", rx: 3 });
    g.appendChild(bandRect);
    if (r.status !== "ok") {
      const h = Math.max(3, y(0) - y(r.ms));
      g.appendChild(svgEl("path", { d: barPath(x, y(0) - h, barW, h, true, "up"), fill: "var(--status-critical)" }));
    } else {
      const cloak = r.cloakMs ?? 0;
      const provider = r.providerMs ?? Math.max(0, r.ms - cloak);
      const rest = Math.max(0, r.ms - cloak - provider);
      const segs = [
        { v: cloak + rest, color: TRAFFIC.parts[0].color },
        { v: provider, color: TRAFFIC.parts[1].color }
      ].filter((s) => s.v > 0);
      let acc = 0;
      segs.forEach((s, k) => {
        const y0 = y(acc);
        const y1 = y(acc + s.v);
        acc += s.v;
        const top = k === segs.length - 1;
        const h = y0 - y1 - (top ? 0 : 2);
        if (h > 0.5) g.appendChild(svgEl("path", { d: barPath(x, y1 + (top ? 0 : 2), barW, h, top, "up"), fill: s.color }));
      });
    }
    const hit = svgEl("rect", { x: m.left + band * i, y: m.top, width: band, height: ih + m.bottom - 4, class: "hit" });
    hit.addEventListener("mousemove", (e) => {
      bandRect.classList.add("on");
      showTooltip(e, `${trafficTime(r.at)} · ${r.connectionName ?? "no key"}`, [
        { label: "Status", value: TRAFFIC.status[r.status]?.label ?? r.status },
        { label: TRAFFIC.parts[0].label, value: fmtMs(r.cloakMs), color: TRAFFIC.parts[0].color },
        { label: TRAFFIC.parts[1].label, value: fmtMs(r.providerMs), color: TRAFFIC.parts[1].color },
        ...(r.firstTokenMs !== undefined ? [{ label: "First token from AI service", value: fmtMs(r.firstTokenMs) }] : []),
        { label: "Total", value: fmtMs(r.ms) },
        { label: "Values hidden", value: String(r.replaced) }
      ]);
    });
    hit.addEventListener("mouseleave", () => {
      bandRect.classList.remove("on");
      hideTooltip();
    });
    g.appendChild(hit);
    svg.appendChild(g);
  });
  host.appendChild(svg);
}

function renderTrafficByConn(summary) {
  const host = document.getElementById("trafficByConn");
  if (!host) return;
  if (!summary.byConnection.length) {
    host.innerHTML = `<div class="viz-empty">No calls yet.</div>`;
    return;
  }
  host.innerHTML =
    `<table class="data-table compact"><thead><tr><th>AI service</th><th class="num">Calls</th><th class="num">Failed</th><th class="num">Typical</th><th class="num">Slowest 5%</th><th class="num">Values hidden</th></tr></thead><tbody>` +
    summary.byConnection
      .map((c) => `<tr><td>${escapeHtml(c.name)}</td><td class="num">${c.calls}</td><td class="num">${c.failed}</td><td class="num">${fmtMs(c.medianMs)}</td><td class="num">${fmtMs(c.p95Ms)}</td><td class="num">${c.valuesHidden}</td></tr>`)
      .join("") +
    `</tbody></table>`;
}

const CONTENT_NAMES = { prose: "Writing", data: "Data (JSON, CSV, forms)", log: "Logs, stack traces", code: "Code", blob: "Encoded / minified", image: "Images" };

function renderTrafficByContent(summary) {
  const host = document.getElementById("trafficByContent");
  if (!host) return;
  const rows = summary.byContent || [];
  if (!rows.length) {
    host.innerHTML = `<div class="viz-empty">No calls yet.</div>`;
    return;
  }
  const amount = (r) =>
    r.kind === "image"
      ? `${r.amount} image${r.amount === 1 ? "" : "s"}${r.cached ? ` (${r.cached} read before)` : ""}`
      : r.kind.startsWith("file:")
        ? `${r.amount} file${r.amount === 1 ? "" : "s"}`
        : `${r.amount >= 10000 ? `${Math.round(r.amount / 1000)}k` : r.amount.toLocaleString()} chars`;
  const name = (k) => CONTENT_NAMES[k] || (k.startsWith("file:") ? `.${k.slice(5)} file` : k);
  host.innerHTML =
    `<table class="data-table compact"><thead><tr><th>Content</th><th class="num">Calls</th><th class="num">Amount</th><th class="num">Swaparang's time</th><th class="num">Models</th><th class="num">Images</th></tr></thead><tbody>` +
    rows
      .map((r) => `<tr><td>${escapeHtml(name(r.kind))}</td><td class="num">${r.calls}</td><td class="num">${escapeHtml(amount(r))}</td><td class="num">${fmtMs(r.cloakMedianMs)}</td><td class="num">${fmtMs(r.modelsMedianMs)}</td><td class="num">${fmtMs(r.imagesMedianMs)}</td></tr>`)
      .join("") +
    `</tbody></table>`;
}

function renderTrafficCalls(calls) {
  const host = document.getElementById("trafficCalls");
  if (!host) return;
  if (!calls.length) {
    host.innerHTML = `<div class="viz-empty">No calls yet.</div>`;
    return;
  }
  host.innerHTML = calls
    .slice(0, 50)
    .map((c) => {
      const st = TRAFFIC.status[c.status] ?? { chip: "warning", label: c.status };
      const detail = [
        c.sent !== undefined ? `<div class="traffic-label">What ${escapeHtml(c.connectionName ?? "the AI service")} received</div><pre class="code-box traffic-pre">${escapeHtml(c.sent || "(no text)")}</pre>` : "",
        c.reply ? `<div class="traffic-label">What it sent back (before real values were put back)</div><pre class="code-box traffic-pre">${escapeHtml(c.reply)}</pre>` : "",
        c.error ? `<div class="traffic-label">Problem</div><pre class="code-box traffic-pre">${escapeHtml(c.error)}</pre>` : "",
        c.blockedBy ? `<div class="traffic-label">Blocked by</div><div>${escapeHtml(c.blockedBy)}</div>` : "",
        `<div class="traffic-meta">${escapeHtml(
          [
            `Key: ${c.keyName ?? "none"}`,
            c.model ? `Model: ${c.model}` : "",
            c.api === "anthropic" ? "Anthropic style" : "OpenAI style",
            c.stream ? "streamed" : "",
            `HTTP ${c.httpStatus}`,
            c.cloakMs !== undefined ? `Swaparang ${fmtMs(c.cloakMs)}` : "",
            c.firstTokenMs !== undefined ? `First token ${fmtMs(c.firstTokenMs)}` : "",
            c.providerMs !== undefined ? `AI service ${fmtMs(c.providerMs)}` : "",
            c.inputTokens !== undefined ? `Tokens in/out: ${c.inputTokens ?? "?"}/${c.outputTokens ?? "?"}` : ""
          ]
            .filter(Boolean)
            .join(" · ")
        )}</div>`,
        c.trace?.langfuse ? `<div class="traffic-meta"><a href="${escapeHtml(c.trace.langfuse)}" target="_blank" rel="noopener noreferrer">Open trace in Langfuse</a></div>` : "",
        c.trace?.langsmith ? `<div class="traffic-meta">LangSmith run: <code>${escapeHtml(c.trace.langsmith)}</code></div>` : "",
        c.trace?.error ? `<div class="traffic-meta">Trace not sent: ${escapeHtml(c.trace.error)}</div>` : ""
      ].join("");
      return `<details class="traffic-row" data-id="${escapeHtml(c.id)}"${TRAFFIC.open.has(c.id) ? " open" : ""}>
        <summary>
          <span class="traffic-time">${escapeHtml(trafficTime(c.at))}</span>
          ${statusChip(st.chip, st.label)}
          <span class="traffic-who">${escapeHtml(c.connectionName ?? "no valid key")}${c.model ? ` <span class="muted">${escapeHtml(c.model)}</span>` : ""}</span>
          <span class="traffic-num">${c.replaced} hidden</span>
          <span class="traffic-num">${escapeHtml(fmtMs(c.ms))}</span>
        </summary>
        <div class="traffic-detail">${detail}</div>
      </details>`;
    })
    .join("");
  host.querySelectorAll("details.traffic-row").forEach((d) =>
    d.addEventListener("toggle", () => (d.open ? TRAFFIC.open.add(d.dataset.id) : TRAFFIC.open.delete(d.dataset.id)))
  );
}

function renderTrafficTracing(t) {
  const el = document.getElementById("trafficTracing");
  if (!el) return;
  const parts = [t.langfuse ? `Langfuse: on (${t.langfuse})` : "Langfuse: off", t.langsmith ? `LangSmith: on (project ${t.langsmith})` : "LangSmith: off"];
  el.textContent = `Traces: ${parts.join(" · ")}. ${t.langfuse || t.langsmith ? "Each call is sent there with stand-ins only." : "Set LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY, or LANGSMITH_TRACING=true and LANGSMITH_API_KEY, on the server to send each call there too."}`;
}

async function loadTraffic() {
  if (TRAFFIC.busy) return;
  TRAFFIC.busy = true;
  try {
    const res = await fetch("/api/gateway/traffic?limit=200");
    if (!res.ok) return;
    const data = await res.json();
    renderTrafficKpis(data);
    renderTrafficChart(data.calls);
    renderTrafficByConn(data.summary);
    renderTrafficByContent(data.summary);
    renderTrafficCalls(data.calls);
    renderTrafficTracing(data.tracing);
  } catch {
    // server unreachable: keep what is shown
  } finally {
    TRAFFIC.busy = false;
  }
}

function startTraffic() {
  loadTraffic();
  clearInterval(TRAFFIC.timer);
  TRAFFIC.timer = setInterval(() => {
    if (document.visibilityState === "visible" && document.getElementById("trafficAuto")?.checked) loadTraffic();
  }, 5000);
}

document.getElementById("trafficRefreshBtn")?.addEventListener("click", loadTraffic);
document.getElementById("trafficClearBtn")?.addEventListener("click", async () => {
  if (!window.confirm("Clear the gateway traffic list? Traces already sent to Langfuse or LangSmith stay there.")) return;
  await fetch("/api/gateway/traffic/clear", { method: "POST" });
  TRAFFIC.open.clear();
  loadTraffic();
});
startTraffic();

// ---------- Documents in images ----------
const DOC_ACTION_LABELS = { cloak: "Cloak and send", text: "Text only (no picture)", block: "Block" };
const docState = { types: [], saved: null, draft: null, canEdit: false };
const docEl = (id) => document.getElementById(id);
const docOptions = (value, disabled) =>
  `<select ${disabled ? "disabled" : ""}>${Object.entries(DOC_ACTION_LABELS).map(([v, l]) => `<option value="${v}"${v === value ? " selected" : ""}>${escapeHtml(l)}</option>`).join("")}</select>`;

function loadDocuments(d) {
  docState.types = d.types || [];
  docState.saved = structuredClone(d.policy);
  docState.draft = structuredClone(d.policy);
  docState.canEdit = guardState.canEdit;
  const badge = docEl("docBadge");
  if (badge) {
    badge.textContent = !d.ocr ? "OCR: not set up" : d.model ? "OCR and local model: on" : "OCR: on (rules only)";
    badge.className = `badge ${d.ocr ? "ok" : "muted"}`;
    badge.title = d.ocr ? (d.model ? "Unclear documents are asked to the local model" : "Set SWAPARANG_DOCUMENT_MODEL to ask a local model about unclear documents") : "Set OCR_URL to read images";
  }
  renderDocuments();
}

function renderDocuments() {
  const body = docEl("docRows");
  if (!body || !docState.draft) return;
  const off = !docState.canEdit;
  docEl("docLockedNote").hidden = docState.canEdit;
  body.innerHTML = docState.types
    .map((t) => `<tr data-doc="${escapeHtml(t.id)}"><td><div class="doc-type">${escapeHtml(t.label)}</div><div class="doc-hint">${escapeHtml(t.hint)}</div></td><td>${docOptions(docState.draft.actions[t.id] || "cloak", off)}</td><td class="doc-why">${escapeHtml(t.why)}</td></tr>`)
    .join("");
  body.querySelectorAll("tr").forEach((tr) =>
    tr.querySelector("select").addEventListener("change", (e) => {
      docState.draft.actions[tr.dataset.doc] = e.target.value;
      docDirty();
    })
  );
  const unsure = docEl("docUnsure");
  unsure.innerHTML = Object.entries(DOC_ACTION_LABELS).map(([v, l]) => `<option value="${v}"${v === docState.draft.unsure ? " selected" : ""}>${escapeHtml(l)}</option>`).join("");
  unsure.disabled = off;
  docEl("docMin").value = docState.draft.minConfidence;
  docEl("docMin").disabled = off;
  docEl("docMessage").value = docState.draft.message || "";
  docEl("docMessage").disabled = off;
  docEl("docSaveBtn").hidden = off;
  docEl("docDiscardBtn").hidden = off;
  docDirty();
}

function docDirty() {
  const dirty = JSON.stringify(docState.draft) !== JSON.stringify(docState.saved);
  const st = docEl("docStatus");
  if (st && docState.canEdit) {
    st.textContent = dirty ? "Unsaved changes." : "";
    st.className = "guard-status";
  }
  return dirty;
}

docEl("docUnsure")?.addEventListener("change", (e) => {
  docState.draft.unsure = e.target.value;
  docDirty();
});
docEl("docMin")?.addEventListener("input", (e) => {
  docState.draft.minConfidence = Number(e.target.value);
  docDirty();
});
docEl("docMessage")?.addEventListener("input", (e) => {
  docState.draft.message = e.target.value;
  docDirty();
});
docEl("docDiscardBtn")?.addEventListener("click", () => {
  docState.draft = structuredClone(docState.saved);
  renderDocuments();
});
docEl("docSaveBtn")?.addEventListener("click", async () => {
  const st = docEl("docStatus");
  const res = await fetch("/api/guardrails/documents", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ policy: docState.draft }) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    st.textContent = (data.errors || [data.error || "Couldn't save."]).join(" ");
    st.className = "guard-status error";
    return;
  }
  docState.saved = structuredClone(data.policy);
  docState.draft = structuredClone(data.policy);
  renderDocuments();
  st.textContent = "Saved. Images are checked this way from now on.";
  st.className = "guard-status ok";
});

const readFileAsDataUrl = (file) =>
  new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });

docEl("docTestBtn")?.addEventListener("click", async () => {
  const out = docEl("docTestResult");
  const file = docEl("docTestFile").files?.[0];
  const text = docEl("docTestInput").value;
  out.textContent = file ? "Reading the image…" : "Checking…";
  try {
    const body = file ? { image: await readFileAsDataUrl(file) } : { text };
    const res = await fetch("/api/guardrails/documents/test", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      out.innerHTML = `<div class="blocked">${escapeHtml(data.error || "Couldn't check that document.")}</div>`;
      return;
    }
    const d = data.document;
    const pct = Math.round(d.confidence * 100);
    const how = d.by === "model" ? "the local model" : d.by === "rules" ? "clear signs in the text" : "nothing";
    const what = data.unsure ? `Not sure (best guess: ${escapeHtml(d.label)}, ${pct}%)` : `${escapeHtml(d.label)} (${pct}% sure, from ${how})`;
    const result =
      data.action === "block"
        ? `<div class="blocked">Blocked: ${escapeHtml(data.message || "")}</div>`
        : data.action === "text"
          ? "<div>Only its text goes to the AI, with personal details replaced. The picture stays here.</div>"
          : "<div>Personal details in the image are replaced, then it goes to the AI.</div>";
    const signs = d.signals?.length ? `<div class="doc-signals">Signs: ${d.signals.map(escapeHtml).join(", ")}</div>` : "";
    out.innerHTML = `<div><strong>${what}</strong></div>${result}${signs}`;
  } catch (e) {
    out.innerHTML = `<div class="blocked">${escapeHtml(e.message || String(e))}</div>`;
  }
});
