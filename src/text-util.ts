/** Remove trailing "/" characters. A loop, not /\/+$/: that regex is quadratic on strings with many slashes. */
export function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
  return end === s.length ? s : s.slice(0, end);
}

/** Strip <!-- ... --> blocks in linear time (a lazy regex rescans the rest of the text for each unclosed "<!--"). */
export function stripXmlComments(s: string): string {
  let out = "";
  let i = 0;
  for (;;) {
    const start = s.indexOf("<!--", i);
    if (start < 0) return out + s.slice(i);
    out += s.slice(i, start);
    const end = s.indexOf("-->", start + 4);
    if (end < 0) return out; // unclosed comment runs to the end
    i = end + 3;
  }
}

/** Contents of each top-level "( ... )" group, in linear time. */
export function parenGroups(s: string): string[] {
  const out: string[] = [];
  let i = 0;
  for (;;) {
    const open = s.indexOf("(", i);
    if (open < 0) return out;
    const close = s.indexOf(")", open + 1);
    if (close < 0) return out;
    if (close > open + 1) out.push(s.slice(open + 1, close));
    i = close + 1;
  }
}

/** One line for a log: control characters (newlines included) shown as spaces so input can't forge log lines. */
export function logSafe(s: string, max = 300): string {
  return s.slice(0, max).replace(/[\u0000-\u001f\u007f]/g, " ");
}

/**
 * A column name as a row's property. "__proto__" is the one name JavaScript doesn't store as given:
 * the whole column would silently go missing, so it gets another.
 */
export const columnKey = (name: string): string => (name === "__proto__" ? "proto" : name);
