// A request shaped like DeepSeek Harness's: runtime context and skill catalog as <system-reminder> user
// messages, the person's prompt, then the time context as a plain user message. Shows what Swaparang does
// to each part: typed or not, which message is taken as the question, what the rules change, and how
// many decision-model questions it costs. Inside the cloak container: node dsh-request.mjs
const { SwaparangState } = await import("/app/dist/cache.js");
const { encodeText } = await import("/app/dist/encoder.js");
const { promptSeederFromEnv } = await import("/app/dist/prompt-models.js");
const { isHarnessNote, newestTypedUserIndex } = await import("/app/dist/harness-notes.js");
const { candidateSpans } = await import("/app/dist/decision.js");

const runtime = `<system-reminder>
The following information describes your current session:

working-directory:current
Current working directory: "F:\\\\code project\\\\Superharness".

sandbox:policy
Current DSH file policy: workspace-write. Any available operation enforced by the DSH file sandbox may modify files under the session workspace: "F:\\\\code project\\\\Superharness". Some platform temporary areas may also be writable.

approval:policy
Approval prompts are enabled in this session: operations that require approval may ask through the configured answerers; without an available answerer, the request fails closed.

subagent:identity
You are the root agent. Your name is "lead".
To message other agents, use send_message({ agent: "<agent-name>", message: "..." }).

harness:source
Current DeepSeek Harness implementation checkout: "E:\\\\deepseek\\\\resources\\\\app.asar\\\\dsh\\\\".

app:web-surface
Current DeepSeek Harness Web GUI URL: "http://127.0.0.1:60826".
</system-reminder>`;
const catalog = `<system-reminder>
A skill is a reusable set of task-specific instructions. The following skills are available in this session:

<available_skills>
* \`animejs\` Anime.js adapter patterns for HyperFrames. Use when writing Anime.js animations or timelines inside HyperFrames compositions, registering animations on window.__hfAnime.
* \`remotion-to-hyperframes\` Translate an existing Remotion (React-based) video composition into a HyperFrames HTML composition.
* \`gsap\` GSAP animation reference for HyperFrames. Covers gsap.to(), from(), fromTo(), easing, stagger.
* \`tailwind\` Tailwind CSS v4.2 browser-runtime patterns for HyperFrames compositions.
* \`office-xlsx\` Read, create, edit, and validate Excel workbooks, data, and formulas (.xlsx).
</available_skills>

If the user names a skill, call the \`skill\` tool with the exact skill name before taking task actions.
</system-reminder>`;
const prompt = process.argv[2] || "Write a short, friendly email to Meera Iyer (meera.iyer@example.com) confirming our call and stay at Marriott on Friday at 3 pm.";
const time = `Time sampled while preparing turn 1, step 1: 2026-12-10T10:46:56+05:30[Asia/Calcutta]
Browser time zone for this request: Asia/Calcutta. Interpret otherwise-unqualified dates and times in this zone.
Elapsed since the preceding model-visible message: unavailable.`;

const messages = [
  { role: "system", content: "You are DSH, a coding agent." },
  { role: "user", content: runtime },
  { role: "user", content: catalog },
  { role: "user", content: prompt },
  { role: "user", content: time }
];
const q = newestTypedUserIndex(messages, (m) => m.role, (m) => [m.content]);
console.log(`taken as the person's question: message ${q} (${q === 3 ? "the prompt" : "NOT the prompt"})`);
const state = new SwaparangState({ salt: "dsh-" + Date.now() });
const seed = promptSeederFromEnv(process.env);
for (const [i, m] of messages.entries()) {
  const typed = m.role === "user" && !isHarnessNote(m.content);
  console.log(`\n[${i}] ${m.role} typed=${typed} ${typed ? `model questions about: ${JSON.stringify(candidateSpans(m.content))}` : ""}`);
}
const t0 = Date.now();
if (seed) await seed(messages.map((m) => ({ text: m.content, typed: m.role === "user" && !isHarnessNote(m.content) })), state);
console.log(`\nmodel time: ${Date.now() - t0} ms`);
for (const [i, m] of messages.entries()) {
  const { cloaked } = await encodeText(m.content, state);
  if (cloaked === m.content) console.log(`[${i}] unchanged`);
  else {
    const a = m.content.split(/(\s+)/), b = cloaked.split(/(\s+)/);
    console.log(`[${i}] CHANGED:`, a.map((w, k) => (w !== b[k] ? `${w} -> ${b[k]}` : null)).filter(Boolean).slice(0, 12).join(" | "));
  }
}
