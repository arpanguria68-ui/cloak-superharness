// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Notes a harness adds to the conversation as a user message, not typed by the person:
 * "[model changed: ... the session continues with vendor/model]", "<system-reminder>...</system-reminder>".
 * They are not the person's question (the trace, the guardrail query), and the local models need not
 * read them as typed text (they are full of model names and paths, not people).
 */

/** One bracketed block, or only XML-style tagged blocks, and nothing else */
export function isHarnessNote(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (/^\[[^[\]]*\]$/s.test(t)) return true;
  return /^(?:<([a-z][\w-]*)(?:\s[^>]*)?>[\s\S]*?<\/\1>\s*)+$/i.test(t);
}

/**
 * Index of the person's newest message: the newest user message that is not only harness notes
 * (one with no text, such as an image, counts as theirs), else the newest user message. -1 when none.
 */
export function newestTypedUserIndex<M>(messages: M[], role: (m: M) => string | undefined, texts: (m: M) => string[]): number {
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (role(messages[i]) !== "user") continue;
    if (lastUser < 0) lastUser = i;
    const parts = texts(messages[i]).filter((s) => s.trim());
    if (!parts.length || !parts.every(isHarnessNote)) return i;
  }
  return lastUser;
}
