// SPDX-License-Identifier: AGPL-3.0-only
import crypto from "node:crypto";
import { SwaparangState } from "./cache.js";
import { SwaparangEngine, SwaparangSheetResult } from "./engine.js";
import { decodePayload } from "./decoder.js";
import { serializeToCsv, writeXlsxBuffer } from "./formats.js";
import { traceRoundtripWithLangfuse } from "./langfuse.js";
import { traceRoundtripWithLangSmith } from "./langsmith.js";
import { LangfuseConfig, LangfuseTraceReport, LangSmithConfig, LangSmithTraceReport, Row, SheetTable } from "./types.js";

export interface StoredDataset {
  id: string;
  filename: string;
  createdAt: string;
  totalRows: number;
  tables: SheetTable[];
  /** the account (or guest) that uploaded it: the only one who may use it */
  owner: string;
}

export class DatasetStore {
  private datasets = new Map<string, StoredDataset>();
  private maxEntries = 6;

  put(tables: SheetTable[], filename = "upload.csv", owner = ""): StoredDataset {
    const id = crypto.randomBytes(6).toString("hex");
    const totalRows = tables.reduce((sum, t) => sum + t.rows.length, 0);
    const entry: StoredDataset = {
      id,
      filename,
      createdAt: new Date().toISOString(),
      totalRows,
      tables,
      owner
    };
    this.datasets.set(id, entry);
    while (this.datasets.size > this.maxEntries) {
      const oldestKey = this.datasets.keys().next().value;
      if (oldestKey) this.datasets.delete(oldestKey);
      else break;
    }
    return entry;
  }

  /** The dataset when it is this owner's; someone else's reads as missing */
  get(id: string, owner = ""): StoredDataset | undefined {
    const ds = this.datasets.get(id);
    return ds?.owner === owner ? ds : undefined;
  }

  deleteOwner(owner: string): void {
    for (const [id, ds] of this.datasets) if (ds.owner === owner) this.datasets.delete(id);
  }

  clear(): void {
    this.datasets.clear();
  }
}

export interface BatchRoundtripSheetSummary {
  sheetName: string;
  rowCount: number;
  chunkCount: number;
  encodeMs: number;
  decodeMs: number;
  vaultEpoch: string;
  integrity: string;
  integrityOk: boolean;
  sourceDigestBefore?: string;
  sourceDigestAfter?: string;
  sourceIntegrityMatch?: boolean;
  restoredCells: number;
  exactMatchCells: number;
  oneWayCells: number;
  mismatchedCells: number;
  perColumnStats: Array<{
    name: string;
    concept: string;
    method: string;
    confidence: number;
    handling: string;
    action: string;
    cloakedCells: number;
    exactMatchCells: number;
    oneWayCells: number;
    mismatchedCells: number;
  }>;
  unknownTokens: Array<{ rowIndex: number; column: string; token: string }>;
  residualWarnings: string[];
  columns: SwaparangSheetResult["columns"];
  sampleDiffs: Array<{ rowIndex: number; original: Row; cloaked: Row; decoded: Row }>;
  mismatchSamples: Array<{ rowIndex: number; column: string; original: unknown; cloaked: unknown; decoded: unknown }>;
}

export interface BatchJobStatus {
  jobId: string;
  status: "running" | "completed" | "failed";
  createdAt: string;
  finishedAt?: string;
  batchSize: number;
  totalSheets: number;
  completedSheets: number;
  currentSheetName: string;
  totalRows: number;
  processedRows: number;
  currentBatch: number;
  totalBatches: number;
  percent: number;
  elapsedMs: number;
  rowsPerSec: number;
  etaMs: number;
  lastBatchMs: number;
  error?: string;
  report?: {
    ok: boolean;
    vaultSize: number;
    vaultEpoch: string;
    langsmith?: LangSmithTraceReport;
    langfuse?: LangfuseTraceReport;
    sheets: BatchRoundtripSheetSummary[];
  };
}

interface InternalBatchJob extends BatchJobStatus {
  owner: string;
  startedPerf: number;
  cloakedResults: SwaparangSheetResult[];
  decodedTables: SheetTable[];
}

export class BatchJobManager {
  private jobs = new Map<string, InternalBatchJob>();
  private maxJobs = 8;

  startJob(opts: {
    tables: SheetTable[];
    state: SwaparangState;
    /** who started it: the only one who may see or download it */
    owner?: string;
    batchSize?: number;
    enableHybridSemantic?: boolean;
    allowHybridFuzzy?: boolean;
    langsmith?: LangSmithConfig;
    langfuse?: LangfuseConfig;
    sampleLimit?: number;
  }): BatchJobStatus {
    const batchSize = Math.max(50, Math.min(10000, Math.round(opts.batchSize ?? 500)));
    const totalRows = opts.tables.reduce((s, t) => s + t.rows.length, 0);
    const totalBatches = Math.max(
      1,
      opts.tables.reduce((s, t) => s + Math.max(1, Math.ceil(t.rows.length / batchSize)), 0)
    );
    const jobId = crypto.randomBytes(6).toString("hex");

    const job: InternalBatchJob = {
      jobId,
      owner: opts.owner ?? "",
      status: "running",
      createdAt: new Date().toISOString(),
      batchSize,
      totalSheets: opts.tables.length,
      completedSheets: 0,
      currentSheetName: opts.tables[0]?.sheetName ?? "Sheet1",
      totalRows,
      processedRows: 0,
      currentBatch: 0,
      totalBatches,
      percent: totalRows === 0 ? 100 : 0,
      elapsedMs: 0,
      rowsPerSec: 0,
      etaMs: 0,
      lastBatchMs: 0,
      startedPerf: performance.now(),
      cloakedResults: [],
      decodedTables: []
    };

    this.jobs.set(jobId, job);
    while (this.jobs.size > this.maxJobs) {
      const oldestKey = this.jobs.keys().next().value;
      if (oldestKey) this.jobs.delete(oldestKey);
      else break;
    }

    void this.executeJob(job, { ...opts, batchSize });
    return this.toPublicStatus(job);
  }

  private toPublicStatus(job: InternalBatchJob): BatchJobStatus {
    return {
      jobId: job.jobId,
      status: job.status,
      createdAt: job.createdAt,
      finishedAt: job.finishedAt,
      batchSize: job.batchSize,
      totalSheets: job.totalSheets,
      completedSheets: job.completedSheets,
      currentSheetName: job.currentSheetName,
      totalRows: job.totalRows,
      processedRows: job.processedRows,
      currentBatch: job.currentBatch,
      totalBatches: job.totalBatches,
      percent: job.percent,
      elapsedMs: job.status === "running" ? Number((performance.now() - job.startedPerf).toFixed(1)) : job.elapsedMs,
      rowsPerSec: job.rowsPerSec,
      etaMs: job.etaMs,
      lastBatchMs: job.lastBatchMs,
      error: job.error,
      report: job.report
    };
  }

  /** The job when it is this owner's; someone else's reads as missing */
  private find(jobId: string, owner: string): InternalBatchJob | undefined {
    const job = this.jobs.get(jobId);
    return job?.owner === owner ? job : undefined;
  }

  deleteOwner(owner: string): void {
    for (const [id, job] of this.jobs) if (job.owner === owner) this.jobs.delete(id);
  }

  getStatus(jobId: string, owner = ""): BatchJobStatus | undefined {
    const job = this.find(jobId, owner);
    return job ? this.toPublicStatus(job) : undefined;
  }

  async exportArtifact(
    jobId: string,
    format: "csv" | "xlsx" | "payload" | "decoded-csv" | "decoded-xlsx" | "proof",
    owner = ""
  ): Promise<{ contentType: string; filename: string; body: string | Buffer }> {
    const job = this.find(jobId, owner);
    if (!job) throw new Error(`Batch job ${jobId} not found`);
    if (job.status !== "completed") throw new Error(`Batch job ${jobId} is ${job.status}`);

    if (format === "csv") {
      const first = job.cloakedResults[0];
      const csv = first ? serializeToCsv(first.columns.map((c) => c.name), first.cloakedRows) : "";
      return { contentType: "text/csv; charset=utf-8", filename: "cloaked-output.csv", body: csv };
    }
    if (format === "xlsx") {
      const buf = await writeXlsxBuffer(
        job.cloakedResults.map((r) => ({
          sheetName: `${r.sheetName}_Cloaked`,
          headers: r.columns.map((c) => c.name),
          rows: r.cloakedRows
        })),
        job.batchSize
      );
      return {
        contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        filename: "cloaked-output.xlsx",
        body: buf
      };
    }
    if (format === "payload") {
      const outPayload =
        job.cloakedResults.length === 1
          ? job.cloakedResults[0].payload
          : {
              version: 1,
              multiSheet: true,
              vaultEpoch: job.report?.vaultEpoch,
              sheets: job.cloakedResults.map((r) => ({ sheetName: r.sheetName, payload: r.payload }))
            };
      return {
        contentType: "application/json; charset=utf-8",
        filename: "cloaked-payload.json",
        body: JSON.stringify(outPayload, null, 2)
      };
    }
    if (format === "decoded-csv") {
      const first = job.decodedTables[0];
      const csv = first ? serializeToCsv(first.headers, first.rows) : "";
      return { contentType: "text/csv; charset=utf-8", filename: "decoded-output.csv", body: csv };
    }
    if (format === "decoded-xlsx") {
      const buf = await writeXlsxBuffer(
        job.decodedTables.map((t) => ({
          sheetName: `${t.sheetName}_Decoded`,
          headers: t.headers,
          rows: t.rows
        })),
        job.batchSize
      );
      return {
        contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        filename: "decoded-output.xlsx",
        body: buf
      };
    }

    return {
      contentType: "application/json; charset=utf-8",
      filename: "swaparang-integrity-report.json",
      body: JSON.stringify(job.report ?? {}, null, 2)
    };
  }

  private async executeJob(
    job: InternalBatchJob,
    opts: {
      tables: SheetTable[];
      state: SwaparangState;
      batchSize: number;
      enableHybridSemantic?: boolean;
      allowHybridFuzzy?: boolean;
      langsmith?: LangSmithConfig;
      langfuse?: LangfuseConfig;
      sampleLimit?: number;
    }
  ): Promise<void> {
    try {
      const engine = new SwaparangEngine(opts.state);
      const previewCap = Math.max(1, Math.min(25, opts.sampleLimit ?? 8));
      const sheetSummaries: BatchRoundtripSheetSummary[] = [];
      let priorSheetsRows = 0;
      let priorBatches = 0;

      for (const tbl of opts.tables) {
        job.currentSheetName = tbl.sheetName;
        const t0 = performance.now();
        const cloaked = await engine.cloakTable(tbl, {
          enableHybridSemantic: Boolean(opts.enableHybridSemantic),
          chunkSize: opts.batchSize,
          onBatchProgress: (p) => {
            job.processedRows = priorSheetsRows + p.processedRows;
            job.currentBatch = priorBatches + p.chunkIndex + 1;
            job.lastBatchMs = p.batchMs;
            const elapsed = Math.max(1, performance.now() - job.startedPerf);
            job.elapsedMs = Number(elapsed.toFixed(1));
            job.rowsPerSec = Math.round((job.processedRows / elapsed) * 1000);
            job.percent = job.totalRows > 0 ? Math.min(99, Math.round((job.processedRows / job.totalRows) * 100)) : 99;
            const remainingRows = Math.max(0, job.totalRows - job.processedRows);
            job.etaMs = job.rowsPerSec > 0 ? Math.round((remainingRows / job.rowsPerSec) * 1000) : 0;
          }
        });
        const t1 = performance.now();
        await new Promise<void>((resolve) => setImmediate(resolve));

        const decoded = decodePayload(cloaked.payload, opts.state, {
          allowHybridFuzzy: Boolean(opts.allowHybridFuzzy)
        });
        const t2 = performance.now();

        job.cloakedResults.push(cloaked);
        job.decodedTables.push({
          sheetName: tbl.sheetName,
          headers: tbl.headers,
          rows: decoded.rows
        });

        const handlingByCol = new Map(cloaked.payload.columns.map((c) => [c.name, c.handling]));
        const profileByCol = new Map(cloaked.columns.map((c) => [c.name, c]));
        let exactMatchCells = 0;
        let oneWayCells = 0;
        let mismatchedCells = 0;
        const mismatchSamples: BatchRoundtripSheetSummary["mismatchSamples"] = [];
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

        sheetSummaries.push({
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
          perColumnStats: tbl.headers.map((h) => {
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
          }),
          unknownTokens: decoded.unknownTokens.slice(0, 20),
          residualWarnings: decoded.residualWarnings.slice(0, 20),
          columns: cloaked.columns,
          sampleDiffs: tbl.rows.slice(0, previewCap).map((origRow, idx) => ({
            rowIndex: idx,
            original: origRow,
            cloaked: cloaked.cloakedRows[idx],
            decoded: decoded.rows[idx]
          })),
          mismatchSamples
        });

        priorSheetsRows += tbl.rows.length;
        priorBatches += Math.max(1, Math.ceil(tbl.rows.length / opts.batchSize));
        job.completedSheets++;
      }

      const [lsReport, lfReport] = await Promise.all([
        traceRoundtripWithLangSmith(
          {
            vaultEpoch: opts.state.vault.epoch,
            vaultSize: opts.state.vault.size(),
            sheets: sheetSummaries
          },
          opts.langsmith
        ),
        traceRoundtripWithLangfuse(
          {
            vaultEpoch: opts.state.vault.epoch,
            vaultSize: opts.state.vault.size(),
            sheets: sheetSummaries
          },
          opts.langfuse
        )
      ]);

      const totalElapsed = Math.max(1, performance.now() - job.startedPerf);
      job.elapsedMs = Number(totalElapsed.toFixed(1));
      job.processedRows = job.totalRows;
      job.currentBatch = job.totalBatches;
      job.percent = 100;
      job.etaMs = 0;
      job.rowsPerSec = Math.round((job.totalRows / totalElapsed) * 1000);
      job.finishedAt = new Date().toISOString();
      job.status = "completed";
      job.report = {
        ok: true,
        vaultSize: opts.state.vault.size(),
        vaultEpoch: opts.state.vault.epoch,
        langsmith: lsReport,
        langfuse: lfReport,
        sheets: sheetSummaries
      };
    } catch (err) {
      job.status = "failed";
      job.finishedAt = new Date().toISOString();
      job.elapsedMs = Number((performance.now() - job.startedPerf).toFixed(1));
      job.error = err instanceof Error ? err.message : String(err);
    }
  }
}
