// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Code and type names where a value would stand. An agent prints a sheet's column types ("Email  str") and
 * writes `print("Email:", r[3])`: read as a value, "str" or "r[3]" gets a stand-in, and that stand-in is then
 * put in every script of the conversation. Nothing here is anybody's data, so it is never learned or replaced.
 */

const TYPE =
  "(?:<class '[\\w.]+'>|[a-z]+64\\[[^\\]\\n]{1,20}\\]|(?:var)?char\\(\\d+\\)|(?:VAR)?CHAR\\(\\d+\\)|(?:decimal|numeric|DECIMAL|NUMERIC)\\(\\d+(?:, ?\\d+)?\\)|[ui]?int(?:8|16|32|64)?|uint(?:8|16|32|64)?|U?Int(?:8|16|32|64)|float(?:16|32|64)?|Float(?:32|64)|str|string|object|bool|boolean|Boolean|category|double|bigint|BIGINT|varchar|VARCHAR|datetime|timestamp|True|False|true|false|None|null|undefined|NaN|EmailStr|any)";
const TYPE_ONLY = new RegExp(`^${TYPE}$`);
const TYPE_FIRST = new RegExp(`^${TYPE}\\s*[;,|)\\]}?=]`);

// row[3], row["Email"], row[idx["Email"]], df.iloc[:, 2], Optional[str]; not d["9845012377"]
const KEY = `(?:"(?![^"\\n]*(?:\\d{4}|@))[^"\\n]{1,60}"|'(?![^'\\n]*(?:\\d{4}|@))[^'\\n]{1,60}'|[:\\d, -]{1,12}|[A-Za-z_]\\w{0,40})`;
const INDEXED = `[A-Za-z_]\\w{0,40}(?:\\.\\w{1,40}){0,4}(?:\\[(?:${KEY}|[A-Za-z_]\\w{0,40}\\[${KEY}\\])\\])+`;
// row.email, user.firstName, rec.phone_number: the field's own name; not the login "rahul.david"
const FIELD = "[a-z_]\\w{0,40}\\.(?:[a-z]+_|[a-z]+(?=[A-Z]))*(?:[Ee]?[Mm]ail|[Pp]hone|[Mm]obile|[Nn]ame|[Aa]ddress|[Cc]ity|[Nn]umber|[Ii]d)";

const IN_CODE = new RegExp(`(?<![\\w.@-])(?:${INDEXED}|${FIELD}(?![\\w@-]|\\.\\w)|${TYPE}(?![\\w@(-]|\\.\\w))`, "g");
/** The learned value starts with code, whatever was swept up after it ("row[idx[", "row.email, phone: rec.phone }") */
const CODE_FIRST = new RegExp(`^(?:${INDEXED}|${FIELD}(?![\\w@-]|\\.\\w)|[A-Za-z_]\\w{0,40}\\[[A-Za-z_]\\w{0,40}\\[)`);

/** A type name or yes/no on its own: "str", "int64", "datetime64[ns]", "False" */
export const isTypeWord = (v: string): boolean => v.length <= 40 && TYPE_ONLY.test(v.trim());

/** Something learned as a value that is code. One with an address or a long number in it stays a value */
export const isCodeValue = (v: string): boolean => isTypeWord(v) || (!/\d{4}|@/.test(v) && (CODE_FIRST.test(v) || TYPE_FIRST.test(v)));

const AFTER_LABEL = /(?:[:=]\s{0,30}["'`]?|[:=]\s?["'`]\s{0,3},\s{0,3})$/;
const SECRET_LABEL = /(?:pass|pwd|secret|token|key|credential)\w*["'`]?\s*[:=][\s"'`,]*$/i;

/** Where code stands after a label ("Email:", r[3]). What a password label is followed by is judged on its own */
export function codeAfterLabels(text: string): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  for (const m of text.matchAll(IN_CODE)) {
    const before = text.slice(Math.max(0, m.index! - 60), m.index!);
    if (AFTER_LABEL.test(before) && !SECRET_LABEL.test(before)) out.push({ start: m.index!, end: m.index! + m[0].length });
  }
  return out;
}
