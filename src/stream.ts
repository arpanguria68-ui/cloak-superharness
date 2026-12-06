// SPDX-License-Identifier: AGPL-3.0-only
import * as arrow from "apache-arrow";
import { Row } from "./types.js";

export const DEFAULT_CHUNK_SIZE = 5000;

export interface ArrowChunk {
  chunkIndex: number;
  startRow: number;
  rows: Row[];
  table: arrow.Table;
  byteEstimate: number;
}

/**
 * Sample first N + strided rows across the dataset for fast column profiling.
 */
export function sampleRows(rows: Row[], maxSample = 60): Row[] {
  if (rows.length <= maxSample) return rows;
  const headCount = Math.min(25, Math.floor(maxSample / 2));
  const sampled: Row[] = rows.slice(0, headCount);
  const remaining = maxSample - headCount;
  const stride = Math.max(1, Math.floor((rows.length - headCount) / remaining));
  for (let i = headCount; i < rows.length && sampled.length < maxSample; i += stride) {
    sampled.push(rows[i]);
  }
  return sampled;
}

/**
 * Convert a row chunk into an Apache Arrow Table (columnar string representation).
 */
export function rowsToArrowTable(headers: string[], rows: Row[]): arrow.Table {
  const columns: Record<string, string[]> = {};
  for (const h of headers) {
    columns[h] = rows.map((r) => {
      const v = r[h];
      return v === null || v === undefined ? "" : String(v);
    });
  }
  return arrow.tableFromArrays(columns);
}

/**
 * Async generator yielding 5,000-row Apache Arrow chunks so peak memory stays bounded by chunk size.
 */
export async function* streamArrowChunks(
  headers: string[],
  rows: Row[],
  chunkSize = DEFAULT_CHUNK_SIZE
): AsyncGenerator<ArrowChunk> {
  if (rows.length === 0) return;
  const safeChunkSize = Math.max(1, chunkSize);
  let chunkIndex = 0;
  for (let start = 0; start < rows.length; start += safeChunkSize) {
    const slice = rows.slice(start, start + safeChunkSize);
    const table = rowsToArrowTable(headers, slice);
    const probe = slice.slice(0, Math.min(20, slice.length));
    const avgBytes =
      probe.reduce((acc, r) => acc + JSON.stringify(r).length, 0) / Math.max(1, probe.length);
    const byteEstimate = Math.round(avgBytes * slice.length);
    yield {
      chunkIndex,
      startRow: start,
      rows: slice,
      table,
      byteEstimate
    };
    chunkIndex++;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
