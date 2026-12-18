// SPDX-License-Identifier: AGPL-3.0-only
/**
 * An agent working on a file through tools can get stuck: it sends a command that cannot work, reads
 * the same error, and sends it again, for an hour. The gateway sees every step, so it
 *   1. adds a short note to a failed result: what the error means and how to write the command, and
 *   2. ends the turn with a plain message once the same call has failed the same way many times.
 * Only failures end a turn: asking "is it done yet?" ten times is fine. A note depends only on what
 * came before it, so a provider's prompt cache keeps working.
 *
 * SWAPARANG_LOOP_STOP: failures of one call in one turn before it is ended (default 8; "off" = never).
 */
import { isHarnessNote } from "./harness-notes.js";

export interface ToolStep {
  name: string;
  /** the call's arguments, as an object or JSON text */
  args: unknown;
  result: string;
}

export interface LoopReport {
  /** a note for each step's result, or undefined */
  notes: Array<string | undefined>;
  /** set when the turn should end: the same call failed this many times */
  stop?: { name: string; times: number };
}

const DEFAULT_STOP = 8;
const NOTE_FROM = 3;

export function loopStopFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const v = env.SWAPARANG_LOOP_STOP?.trim();
  if (!v) return DEFAULT_STOP;
  if (/^(?:off|none|false|no|0)$/i.test(v)) return Infinity;
  const n = Number(v);
  return Number.isInteger(n) && n >= 3 ? n : DEFAULT_STOP;
}

/** What the call does, without the words that only describe it */
function callKey(step: ToolStep): string {
  let a = step.args;
  if (typeof a === "string") {
    try {
      a = JSON.parse(a);
    } catch {
      return `${step.name}\n${a}`;
    }
  }
  if (a && typeof a === "object" && !Array.isArray(a)) {
    const rest = Object.entries(a).filter(([k]) => !/^(?:description|explanation|reason|purpose|justification)$/i.test(k));
    a = rest.sort(([x], [y]) => (x < y ? -1 : 1));
  }
  return `${step.name}\n${JSON.stringify(a)}`;
}

/** The command line in a call, if it has one */
function commandOf(step: ToolStep): string {
  let a = step.args;
  if (typeof a === "string") {
    try {
      a = JSON.parse(a);
    } catch {
      return "";
    }
  }
  const o = (a ?? {}) as Record<string, unknown>;
  const c = o.command ?? o.cmd ?? o.script;
  return typeof c === "string" ? c : "";
}

// Looked for at the two ends: an error is at the start or the end of the output, and a sheet's cells may say "Error"
const ENDS = 2000;
const FAILED =
  /\[?exit code:? -?[1-9]|exited with (?:code|status) [1-9]|Traceback \(most recent call last\)|\bParserError\b|^\s*\w*(?:Error|Exception): |is not recognized as|command not found|No such file or directory|^ResourceUnavailable\b|^\[sandbox: [^\]\n]*denied/im;

function failed(result: string): boolean {
  return FAILED.test(result.length > 2 * ENDS ? `${result.slice(0, ENDS)}\n${result.slice(-ENDS)}` : result);
}

/** The same failure prints other times, process numbers and random codes (dotnet_3fe9eab3) each time */
const sameResult = (s: string) => s.replace(/(?<![a-z\d])[a-f]{0,20}\d[a-f\d]*/gi, "#");

/** What a common failure means, in the words a model can act on */
function adviceFor(step: ToolStep): string | undefined {
  const r = step.result.length > 2 * ENDS ? `${step.result.slice(0, ENDS)}\n${step.result.slice(-ENDS)}` : step.result;
  if (/Unexpected token/.test(r) && /^\s*["']/.test(commandOf(step)))
    return 'PowerShell reads a quoted path at the start of a line as text, not as a program. Put "& " in front of it: & "C:\\path\\python.exe" "C:\\path\\script.py"';
  if (/failed to run: Access to the path '[^'\n]{0,40}\\pipe\\/i.test(r))
    return "The sandbox does not let PowerShell capture a program's output, so a program with | or > after it cannot start. The program itself is allowed and needs no wider permission: run it again with no | or > (and no 2>&1) after it, and limit or save the output inside the script.";
  if (/justification is only valid together with sandbox_permissions/.test(r))
    return 'The command was not run: "justification" was sent without "sandbox_permissions". Leave "justification" out. If the sandbox refused the command because of a | or > after a program, run it without them: that needs no wider permission.';
  if (/UnicodeEncodeError/.test(r)) return 'The console cannot print some characters. Run Python with "-X utf8", or write the output to a UTF-8 file and read that.';
  if (/PermissionError/.test(r) && /\.(?:xls[xmb]?|csv|ods)\b/i.test(r))
    return "The file is probably open in Excel or another program. Save under a new file name, and tell the user.";
  return undefined;
}

/** `steps`: the tool calls of the current turn with their results, oldest first */
export function checkLoops(steps: ToolStep[], stopAt: number = loopStopFromEnv()): LoopReport {
  const seen = new Map<string, number>();
  let stop: LoopReport["stop"];
  const notes = steps.map((step, i) => {
    if (!failed(step.result)) return undefined;
    const key = `${callKey(step)}\n${sameResult(step.result)}`;
    const times = (seen.get(key) ?? 0) + 1;
    seen.set(key, times);
    // only when the newest step is the repeat: an agent that got past it goes on
    if (times >= stopAt && i === steps.length - 1) stop = { name: step.name, times };
    const advice = adviceFor(step);
    const again =
      times >= NOTE_FROM
        ? `This exact call has now failed ${times} times in the same way. Sending it again will fail again: change the command, or tell the user what is done and what is not.`
        : undefined;
    return advice || again ? `\n\n[Gateway note: ${[advice, again].filter(Boolean).join(" ")}]` : undefined;
  });
  return { notes, stop };
}

/** The reply that ends the turn */
export function loopStopText(stop: NonNullable<LoopReport["stop"]>): string {
  return (
    `I stopped here: the same "${stop.name}" command failed ${stop.times} times in the same way, so repeating it would only use up time and tokens. ` +
    "Files made before that are still there. Open them to see if they are what you need, or go on in a new chat: " +
    "this one is full of failed attempts, which the AI tends to copy. If it happens again, a stronger model usually gets past it."
  );
}

// ---------------------------------------------------------------- reading a request

type Part = { type?: string; text?: unknown; [k: string]: unknown };
type Msg = { role?: string; content?: unknown; tool_calls?: unknown; tool_call_id?: unknown; [k: string]: unknown };

const textOf = (c: unknown): string =>
  typeof c === "string" ? c : Array.isArray(c) ? (c as Part[]).map((p) => (typeof p?.text === "string" ? p.text : "")).join("\n") : "";

/** Put the note after a result's text, whichever way it is written */
function append(holder: { content?: unknown }, note: string) {
  if (Array.isArray(holder.content)) holder.content.push({ type: "text", text: note.trim() });
  else holder.content = `${typeof holder.content === "string" ? holder.content : ""}${note}`;
}

/**
 * Check the tool calls in a request (Chat Completions or Anthropic messages). Read it before the text is
 * masked; `addNotes` is for afterwards, so the notes are never taken for the person's data.
 */
export function watchLoops(messages: unknown[], stopAt?: number): { stop?: LoopReport["stop"]; addNotes: () => void } {
  const turns: Array<Array<{ step: ToolStep; holder: { content?: unknown } }>> = [[]];
  const calls = new Map<string, { name: string; args: unknown }>();
  const done = (id: unknown, holder: { content?: unknown }) => {
    const call = calls.get(String(id));
    if (call) turns[turns.length - 1].push({ step: { ...call, result: textOf(holder.content) }, holder });
  };
  for (const m of messages as Msg[]) {
    if (!m || typeof m !== "object") continue;
    const parts = Array.isArray(m.content) ? (m.content as Part[]).filter((p) => p && typeof p === "object") : [];
    if (m.role === "assistant") {
      for (const tc of Array.isArray(m.tool_calls) ? (m.tool_calls as Array<{ id?: unknown; function?: { name?: unknown; arguments?: unknown } }>) : [])
        if (tc?.function) calls.set(String(tc.id), { name: String(tc.function.name ?? ""), args: tc.function.arguments });
      for (const p of parts) if (p.type === "tool_use") calls.set(String(p.id), { name: String(p.name ?? ""), args: p.input });
    } else if (m.role === "tool") done(m.tool_call_id, m);
    else if (m.role === "user") {
      for (const p of parts) if (p.type === "tool_result") done(p.tool_use_id, p as { content?: unknown });
      const typed = typeof m.content === "string" ? [m.content] : parts.filter((p) => typeof p.text === "string").map((p) => p.text as string);
      // a new message from the person starts a new turn; a harness's reminder does not
      if (typed.some((t) => t.trim() && !isHarnessNote(t))) turns.push([]);
    }
  }
  const reports = turns.map((t) => checkLoops(t.map((x) => x.step), stopAt));
  return {
    stop: reports[reports.length - 1].stop,
    addNotes: () => turns.forEach((t, i) => t.forEach((x, k) => reports[i].notes[k] && append(x.holder, reports[i].notes[k]!)))
  };
}
