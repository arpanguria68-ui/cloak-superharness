// SPDX-License-Identifier: AGPL-3.0-only
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { normalizeHeader } from "./context.js";
import type { ColumnRule } from "./types.js";

/**
 * Column decisions remembered per schema. A schema is identified by its set of column headers, so the
 * next export with the same columns (a new month of the same report, the same database table) reuses
 * what the user chose. Holds header names and decisions only, never a value.
 */

export interface SavedSchema {
  name: string;
  headers: string[];
  rules: Record<string, ColumnRule>;
  updatedAt: string;
  updatedBy?: string;
}

export function schemaFingerprint(headers: string[]): string {
  const norm = [...new Set(headers.map(normalizeHeader))].sort().join("\u0001");
  return crypto.createHash("sha256").update(norm).digest("hex").slice(0, 16);
}

export class SchemaStore {
  private schemas: Record<string, SavedSchema> = {};

  constructor(private filePath?: string) {
    if (filePath && fs.existsSync(filePath)) {
      try {
        this.schemas = (JSON.parse(fs.readFileSync(filePath, "utf8")) as { schemas?: Record<string, SavedSchema> }).schemas ?? {};
      } catch (err) {
        throw new Error(`Could not read schema rules ${filePath}: ${(err as Error).message}`);
      }
    }
  }

  get persisted(): boolean {
    return !!this.filePath;
  }

  get(headers: string[]): SavedSchema | undefined {
    return this.schemas[schemaFingerprint(headers)];
  }

  set(headers: string[], rules: Record<string, ColumnRule>, info: { name: string; by?: string }): SavedSchema {
    const fp = schemaFingerprint(headers);
    const prev = this.schemas[fp]?.rules ?? {};
    const saved: SavedSchema = { name: info.name, headers, rules: { ...prev, ...rules }, updatedAt: new Date().toISOString(), ...(info.by ? { updatedBy: info.by } : {}) };
    this.schemas[fp] = saved;
    this.persist();
    return saved;
  }

  forget(headers: string[]): boolean {
    const fp = schemaFingerprint(headers);
    if (!this.schemas[fp]) return false;
    delete this.schemas[fp];
    this.persist();
    return true;
  }

  list(): Array<SavedSchema & { id: string }> {
    return Object.entries(this.schemas).map(([id, s]) => ({ id, ...s }));
  }

  private persist(): void {
    if (!this.filePath) return;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify({ version: 1, schemas: this.schemas }, null, 2), { mode: 0o600 });
  }
}
