// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The gateway's own system prompt, added to every request it forwards, after cloaking. It tells the
 * provider's model that some values are stand-ins, so it copies them exactly (they decode only when
 * written as given) and doesn't remark on them ("this is a test address"), which would read wrongly
 * once the real value is put back. Fixed text, always first: providers that cache prompt prefixes
 * keep hitting their cache.
 *
 * SWAPARANG_SYSTEM_PROMPT: unset = the default below; "off" = none; any other text replaces it.
 */
export const DEFAULT_SYSTEM_NOTE =
  "Privacy note from the gateway: some names, email addresses, phone numbers, IDs and similar values in this conversation are consistent stand-ins for the real ones. " +
  "A code such as TOK-ABC-1234 stands for one hidden word or label: the same code is always the same value, so count, group and report by it like any other. TOK-HEALTH codes stand for a medical condition, medicine or allergy; the same number with a letter after it is the same one, only with other capitals. " +
  "Treat each one as the real value, copy it exactly as written whenever you use it, and don't comment on whether it looks like a placeholder, test or example value. " +
  "When you work with a spreadsheet or other data file through tools, first print its sheets, column names, types and counts and at most 30 sample rows, then write code that works on the whole file on the user's machine and prints only the results. " +
  "Tables in tool output may be cut to their first rows: the rest stays on the user's machine. " +
  "When a command fails, read the error and change the command before you run it again. In PowerShell, put & before a quoted program path. " +
  "After you write a file, check it once with one short script, then finish and tell the user where it is.";

export function systemNoteFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const v = env.SWAPARANG_SYSTEM_PROMPT;
  if (v === undefined || !v.trim()) return DEFAULT_SYSTEM_NOTE;
  if (/^(off|none|false|0)$/i.test(v.trim())) return undefined;
  return v.trim().replace(/\\n/g, "\n");
}

type ChatMsg = { role?: string; content?: unknown; [k: string]: unknown };

/** Chat Completions: the note goes first in the first system message, or as a new one at the start
 *  (one system message: some models' templates refuse a second) */
export function withSystemNote<M extends ChatMsg>(messages: M[], note: string | undefined): M[] {
  if (!note) return messages;
  const first = messages[0];
  if (first?.role === "system" || first?.role === "developer") {
    const c = first.content;
    const content = typeof c === "string" ? `${note}\n\n${c}` : Array.isArray(c) ? [{ type: "text", text: note }, ...c] : note;
    return [{ ...first, content }, ...messages.slice(1)];
  }
  return [{ role: "system", content: note } as M, ...messages];
}

/** Anthropic Messages: the note goes first in `system` */
export function withAnthropicSystemNote(body: Record<string, unknown>, note: string | undefined): Record<string, unknown> {
  if (!note) return body;
  const sys = body.system;
  const system = typeof sys === "string" && sys ? `${note}\n\n${sys}` : Array.isArray(sys) && sys.length ? [{ type: "text", text: note }, ...sys] : note;
  return { ...body, system };
}
