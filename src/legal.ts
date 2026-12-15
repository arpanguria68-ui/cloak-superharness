// SPDX-License-Identifier: AGPL-3.0-only
import fs from "node:fs";
import path from "node:path";
import type { Express } from "express";

const PAGES = ["privacy", "terms", "dpa"] as const;

export interface LegalInfo {
  service: string;
  operator: string;
  contact: string;
  jurisdiction: string;
  hosting: string;
  hostingRegion: string;
  source: string;
  updated: string;
  reviewDays: number;
  backupDays: number;
  /** true when the operator's own details are not set yet: pages carry a draft notice */
  draft: boolean;
}

export function legalInfoFromEnv(env: NodeJS.ProcessEnv = process.env): LegalInfo {
  const operator = env.SWAPARANG_LEGAL_OPERATOR?.trim() ?? "";
  const contact = env.SWAPARANG_LEGAL_CONTACT?.trim() ?? "";
  return {
    service: env.SWAPARANG_LEGAL_SERVICE?.trim() || "Swaparang",
    operator: operator || "[operator name]",
    contact: contact || "privacy@example.com",
    jurisdiction: env.SWAPARANG_LEGAL_JURISDICTION?.trim() || "India",
    hosting: env.SWAPARANG_LEGAL_HOSTING?.trim() || "Oracle Cloud Infrastructure",
    hostingRegion: env.SWAPARANG_LEGAL_HOSTING_REGION?.trim() || "[hosting region]",
    source: env.SWAPARANG_SOURCE_URL?.trim() || "https://github.com/arpanguria68-ui/swaparang",
    updated: env.SWAPARANG_LEGAL_UPDATED?.trim() || "2026-12-11",
    reviewDays: Number(env.SWAPARANG_REVIEW_TTL_DAYS) || 30,
    backupDays: Number(env.SWAPARANG_BACKUP_KEEP_DAYS) || 14,
    draft: !operator || !contact
  };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function renderLegal(template: string, info: LegalInfo): string {
  const values: Record<string, string> = {
    SERVICE: info.service,
    OPERATOR: info.operator,
    CONTACT: info.contact,
    JURISDICTION: info.jurisdiction,
    HOSTING: info.hosting,
    HOSTING_REGION: info.hostingRegion,
    SOURCE: info.source,
    UPDATED: info.updated,
    REVIEW_DAYS: String(info.reviewDays),
    BACKUP_DAYS: String(info.backupDays)
  };
  const draft = info.draft
    ? `<p class="draft"><strong>Draft.</strong> The operator has not filled in their details yet ` +
      `(SWAPARANG_LEGAL_OPERATOR, SWAPARANG_LEGAL_CONTACT). Have these terms reviewed by a lawyer before relying on them.</p>`
    : "";
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (m, k: string) => (k === "DRAFT" ? draft : k in values ? esc(values[k]) : m));
}

/** /privacy, /terms and /dpa, filled in with the operator's details (mount before express.static) */
export function mountLegal(app: Express, publicDir: string, info: LegalInfo = legalInfoFromEnv()): void {
  const pages = new Map<string, string>();
  for (const p of PAGES) {
    const file = path.join(publicDir, "legal", `${p}.html`);
    if (fs.existsSync(file)) pages.set(p, renderLegal(fs.readFileSync(file, "utf8"), info));
  }
  for (const [p, html] of pages) {
    app.get(`/${p}`, (_req, res) => {
      res.type("html").setHeader("Cache-Control", "public, max-age=300");
      res.send(html);
    });
    // the raw template is not a page of its own
    app.get(`/legal/${p}.html`, (_req, res) => res.redirect(301, `/${p}`));
  }
}
