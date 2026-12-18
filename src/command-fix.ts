// SPDX-License-Identifier: AGPL-3.0-only
/**
 * PowerShell reads a quoted program path at the start of a command as text, so `"C:\py\python.exe" "a.py"`
 * can never run: it needs "& " in front. Models copy the broken form from their own earlier attempts, whatever
 * the error or a note says, so the gateway puts the "& " in before the agent runs the command. Only a command
 * that is certain to fail as written is changed, and only by those two characters.
 *
 * SWAPARANG_FIX_COMMANDS=off leaves commands as the AI wrote them.
 */
const POWERSHELL_TOOL = /^(?:pwsh|powershell)(?:$|[^a-z])/i;
const COMMAND_KEYS = ["command", "cmd", "script"];
/** What may follow a text in PowerShell: "a" -f 1, "a" -replace "b", "a" -eq "c" */
const OPERATOR = /^-(?:f|as|is|isnot|and|or|xor|join|band|bor|bxor|shl|shr|[ci]?(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|contains|notcontains|in|notin|replace|split))(?![\w-])/i;

export const fixesCommands = (env: NodeJS.ProcessEnv = process.env) => !/^(?:0|off|false|no)$/i.test(env.SWAPARANG_FIX_COMMANDS?.trim() ?? "");

/** The command with "& " in front when it starts with a quoted program path that is given arguments */
export function callQuotedProgram(command: string): string {
  const m = /^\s*(?:"([^"\r\n]{1,1000})"|'([^'\r\n]{1,1000})')[ \t]+(?=(\S{1,20}))/.exec(command);
  if (!m || !/\.(?:exe|cmd|bat|com|ps1)$/i.test(m[1] ?? m[2])) return command;
  // an argument, not the rest of an expression or a pipe
  if (!/^["'\w\-/\\.$@]/.test(m[3]) || OPERATOR.test(m[3])) return command;
  return `& ${command.trimStart()}`;
}

/** A tool call's arguments, as an object or JSON text, with its command fixed if it is one for PowerShell */
export function fixCommand<T>(tool: string | undefined, args: T, env: NodeJS.ProcessEnv = process.env): T {
  if (!tool || !POWERSHELL_TOOL.test(tool) || !fixesCommands(env)) return args;
  let o: unknown = args;
  if (typeof args === "string") {
    try {
      o = JSON.parse(args);
    } catch {
      return args;
    }
  }
  if (!o || typeof o !== "object" || Array.isArray(o)) return args;
  const from = o as Record<string, unknown>;
  const key = COMMAND_KEYS.find((k) => typeof from[k] === "string");
  if (!key) return args;
  const fixed = callQuotedProgram(from[key] as string);
  if (fixed === from[key]) return args;
  const out = { ...from, [key]: fixed };
  return (typeof args === "string" ? JSON.stringify(out) : out) as T;
}
