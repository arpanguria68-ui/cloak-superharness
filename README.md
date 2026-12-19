# Swaparang Superharness (`v0.2.0`)

[![CI](https://github.com/arpanguria68-ui/swaparang/actions/workflows/ci.yml/badge.svg)](https://github.com/arpanguria68-ui/swaparang/actions/workflows/ci.yml)
[![CodeQL](https://github.com/arpanguria68-ui/swaparang/actions/workflows/codeql.yml/badge.svg)](https://github.com/arpanguria68-ui/swaparang/actions/workflows/codeql.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/arpanguria68-ui/swaparang/badge)](https://scorecard.dev/viewer/?uri=github.com/arpanguria68-ui/swaparang)
[![Mozilla Observatory](https://img.shields.io/badge/Mozilla%20Observatory-A%2B-brightgreen)](https://developer.mozilla.org/en-US/observatory/analyze?host=swaparang.arpan-guria.in)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)

Local PII-swap pre-router and 3-variant RAG workbench for Excel, CSV/TSV, JSON, XML, SQL dumps, and chat workflows — supporting OpenAI-compatible APIs, Anthropic, and LM Studio.

**Live test service:** https://swaparang.arpan-guria.in. It is a small, invited beta: accounts are created by the admin, and admins get the admin view after signing in.

Running your own? `SWAPARANG_LANDING=1` gives signed-out visitors a front page with a request-access form (sign-in moves to `/signin`; requests wait under **Users & account**, encrypted, for 90 days at most). Guest mode (`SWAPARANG_GUEST`) lets visitors try Swaparang without an account, in a private sandbox with a $15 budget.

## Architecture

- **Variant 1 (`/v1`):** Local Arrow retrieval (BM25 + column pruning) + pre-retrieval prompt cloaking
- **Variant 2 (`/v2`):** Contextual retrieval (invariant prefix + schema legend) + hybrid lexical/semantic header & vault drift decoding
- **Variant 3 (`/v3`):** Cross-sheet cloaked entity-graph retrieval + local aggregations + entity-gated semantic cache

## Quick Start (Zero C-Drive Cache)

All npm and Cargo build artifacts stay inside this project directory via `.npmrc` and `CARGO_HOME`/`CARGO_TARGET_DIR`.

```bash
npm install
npm test
npm start
# Open http://localhost:8787/v1 (or /v2, /v3)
```

## Connect any harness

Swaparang works as a connector for agent harnesses, IDEs, SDKs and automation tools. It provides remote MCP with OAuth (Claude.ai and Desktop custom connectors, ChatGPT), MCP with a bearer key (Claude Code, Cursor, VS Code, Windsurf, Agents SDK, LangChain, n8n), the Anthropic Messages API (Claude Code via `ANTHROPIC_BASE_URL`, Anthropic SDKs) and OpenAI Chat Completions. See [CONNECTORS.md](CONNECTORS.md). The Gateway card's **Connect a harness** picker generates each setup with your address and key.

**Gateway traffic** (right side of the web app) lists every call apps make through the gateway, refreshed every 5 seconds: worked, failed, blocked or bad key, time split between Swaparang and the AI service, values hidden, tokens, and per call what the service received and sent back. Text is kept only as the service saw it (stand-ins, never real values), in memory until restart. Admins see everyone's calls, other users their own. With `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY`, or `LANGSMITH_TRACING=true` and `LANGSMITH_API_KEY`, each call is also sent there as a trace, stand-ins only.

## Gateway: use Swaparang from any app

Superharness is also an OpenAI-compatible endpoint. Apps send requests with a Swaparang key. Every
message, tool argument and attached spreadsheet is cloaked, the request goes to the upstream
provider with the real API key, and the reply comes back decoded, including streamed replies.

1. On the **Gateway** card, add a connection: the local LM Studio, your own OpenAI or Anthropic
   key, or any OpenAI-compatible endpoint (OpenRouter, Groq, vLLM...). Admins can share a
   connection with everyone; users add personal ones. API keys are encrypted on disk
   (`SWAPARANG_GATEWAY_SECRET`, or a random `gateway.key` next to the vault) and never returned.
2. Create a Swaparang key (`swp_...`) for that connection. It is shown once; only its hash is stored.
3. Point the app at the endpoint:

```python
from openai import OpenAI
client = OpenAI(base_url="http://localhost:8787/v1", api_key="swp_...")
r = client.chat.completions.create(model="default", messages=[{"role": "user", "content": "Hello"}])
```

How requests are handled:

- **Routes:** `POST /v1/chat/completions` and `GET /v1/models`, also under `/openai/v1`.
- **Model:** `model: "default"` uses the connection's default model.
- **Guardrails:** organisation and personal rules run before anything is sent.
- **Vaults:** each key owner has their own vault. On the website each account also has its own workbench
  vault, uploads and batch jobs: no other account, an admin's included, can decode or open them.
- **Files:** inline `.xlsx/.csv/.tsv/.json/.xml/.sql`, `.docx`, `.pdf` and `.txt/.md` file parts are supported. Of a Word or PDF file only the masked text is sent.
  Spreadsheets are sent as cloaked CSV, capped at 2,000 rows. Word files and uploaded
  file ids are refused.
- **PDFs:** the file itself is never sent, only its text, masked like typed text. The OCR sidecar reads the
  pages with [MarkItDown](https://github.com/microsoft/markitdown), tables included; a scanned page is read by
  the same OCR as images, on keys that allow images. Every page goes through the document rules below, so a
  passport or ID card on any page stops the request. Pictures, signatures and filled-in form fields are left
  out, and the text says so. Locked or damaged PDFs, more than 100 pages or more than 6 scanned ones
  (`OCR_PDF_PAGES`, `OCR_PDF_SCANS`) are refused.
- **Images:** refused unless an admin creates a key that allows them. On a key that allows images
  and a server with the OCR sidecar (`OCR_URL`), inline images are read, classified as a document type and then cloaked, sent as text only, or blocked (see
  [Images and scanned documents](#images-and-scanned-documents)). An image sent as a link or file ID
  can't be read here, so it is refused on every key (`media_not_checkable`).
- **Audio and video:** refused on every key: they can't be checked.

### Images and scanned documents

With the OCR sidecar running, Swaparang reads the text in every inline image before it is sent:

- **Turned pictures are read upright.** A text detector finds which way the writing runs, so a card
  photographed sideways, upside down or at an angle is turned before it is read. Stand-ins are
  painted along the original angle, and the rest of the picture is left as it was.
- **Text in images is cloaked.** Personal values found in the OCR text get the same stand-ins as
  in typed text, and the stand-ins are painted over the original values in the picture.
- **Hindi is read too.** Each line also goes to a Devanagari reader. Names, addresses and numbers after
  Hindi labels are hidden and get Hindi stand-ins, in pictures and in typed text; the labels stay.
- **Faces are covered.** A face finder looks at every picture, also one without any text, and each face
  becomes a plain grey figure. Nothing of it is left to sharpen or undo.
- **Each image is classified first.** Weighted signs in the OCR text (titles, field labels,
  machine-readable lines, number formats) recognise 18 types from many countries: passports,
  national ID cards (CNI, DNI, Personalausweis, NRIC, Emirates ID...), Aadhaar, PAN, voter IDs,
  driving licences, residence permits, social security and tax numbers, health insurance cards,
  cheques, medical reports, tax forms (W-2, Form 16, P60...), bank statements, payslips, invoices,
  forms, other screenshots and photos. Signs tolerate OCR quirks: words run together, missing
  apostrophes and lost accents. Prose that only mentions a document is never a sure match.
- **Unclear images go to a local model.** Below the confidence threshold, a local model
  (`SWAPARANG_DOCUMENT_MODEL`, else `SWAPARANG_PLAYGROUND_MODEL`) is asked to pick a type; a type the text
  shows no sign of counts half. The model is loaded when the server starts and kept loaded. While it
  can't answer, an image whose text shows some sign of a stricter type is refused with "try again"
  (HTTP 503, `document_check_unavailable`); other images still go, cloaked.
- **Being unsure which card it is doesn't let it through.** Two cards in one picture, or a card whose
  name is cut off, is blocked by its fields and issuer, without asking the model.
- **The admin chooses what happens per type:** cloak and send, text only (the picture is
  replaced by its cloaked text), or block with a message. By default identity, health and cheque
  images are blocked, tax forms go as text only, and statements, payslips, invoices, forms and
  screenshots are cloaked. Settings live in **Guardrails → Documents in images**, with a try box
  that classifies pasted text or an uploaded image without saving or sending anything.
- **An identity card an admin allows is redrawn, not retouched.** Nothing of the original picture is
  sent: known printed words and the stand-ins are written on a plain card, where they stood. So the
  face, signature, QR code and names in a script the OCR can't read never leave.
- A blocked image returns HTTP 422 `document_blocked` on the OpenAI and Anthropic routes.

Not covered yet: signatures in pictures that are not identity cards or cheques (forms, medical reports), handwriting, faces turned far away or very small, names in scripts other than Latin and Devanagari, and images or PDFs through MCP tools. Images sent as links are refused.

### The gateway in your terminal: swaparang-gateway

No web app or account needed. Park your provider's API key once and paste a local address into
any harness:

```bash
npm run gateway            # or: swaparang-gateway (after npm run build / npm link)
```

The first run asks three things: which service (OpenAI, Anthropic, Google Gemini, OpenRouter,
Groq, Mistral, DeepSeek, xAI, NVIDIA, Ollama or LM Studio on this computer, or any other
OpenAI-compatible address), your API key (what you type stays hidden), and a model from the
service's own list. Swaparang checks the key and model with one short test message, then stores the
key encrypted in `~/.swaparang/gateway`. After that the gateway starts and prints, for each service:

```text
NVIDIA  (model: thinkingmachines/inkling-2-small)
  Address (OpenAI style):  http://127.0.0.1:8788/v1
  Address (Anthropic):     http://127.0.0.1:8788
  API key:                 swp_...
  Claude Code:
    $env:ANTHROPIC_BASE_URL="http://127.0.0.1:8788"
    $env:ANTHROPIC_AUTH_TOKEN="swp_..."
```

- **Any harness:** Claude Code and Anthropic SDKs use the Anthropic address; Cursor, Codex CLI,
  Open WebUI, n8n, LangChain and OpenAI SDKs use the `/v1` address. Model `default` (or a
  `claude-...` name on a non-Anthropic service) uses the model you picked.
- **What leaves your computer:** only stand-ins. In a real test the harness asked for a note to
  "Priya Sharma (priya.sharma@example.com, +91 98765 43210)"; NVIDIA received "Vikram Kaur
  (om.nair@corp.invalid, +919293703632)" and the harness got the reply back with the real name.
  Email stand-ins now keep the kind of address: a Gmail, Outlook or other public-mailbox address
  keeps its domain (only the name part changes), an `example.*` address gets another `example.*`
  domain (no more `.test` / `.invalid`, which models commented on), and an employer's domain gets
  an `example.*` one.
- **Harness notes are not your question:** a note a harness adds as a user message
  ("[model changed: …]", `<system-reminder>…</system-reminder>`) is not read by the local models
  as typed text, and the traffic view shows your own newest message, not the note. Model ids,
  paths and versions ("qwen2.5:3b", "vendor/model-2") are never asked about as names.
- **The gateway's system prompt:** every forwarded request starts with a short fixed note, added
  after cloaking, telling the AI service that some values are stand-ins to copy exactly and not
  comment on. It is merged into the first system message (one system message: some models refuse
  two) and never changes, so provider prompt caching keeps working. `SWAPARANG_SYSTEM_PROMPT` replaces
  the text, `off` removes it (`SYSTEM_PROMPT` in the Oracle bundle's `.env`).
- **Exact counts for attached sheets.** An AI model can't count hundreds of rows, so each attached sheet of
  20 rows or more comes with counts, sums and averages per column, made by the gateway over all its rows,
  in stand-ins.
- **Sheets and tables in tool output:** when an agent prints a spreadsheet or table (a pandas print,
  CSV, TSV, markdown, JSON records or lines, Python rows, a PowerShell or SQL table), Swaparang finds
  it by its shape, decides each column from its header and its values (a column of names or of long
  unique numbers is hidden even under a header like "Paid To" or "Ref"), and keeps the layout. Tool
  call arguments are masked field by field, so code an agent writes stays valid JSON. Only the first
  50 rows of each table in tool output are sent (`SWAPARANG_TABLE_ROWS`, `off` for all, `TABLE_ROWS`
  in the Oracle bundle's `.env`), with a note telling the agent to work on the rest with code on your
  machine. For the best results, have the agent profile the file first:
  `python scripts/profile-table.py data.xlsx --rows 30` prints each sheet's columns, types, counts and
  safe ranges plus a sample, which is all an agent needs to write the code that does the real work.
  Untidy workbooks are read as people make them: a title merged across the top, group labels over
  the column names, formulas (the value Excel worked out), blank rows and columns, Hindi headers.
- **Reply check:** after the stand-ins in a reply are put back, the reply is checked before you see it.
  A stand-in still in it (the AI reworded or split it) is put back too. A phone, account, card or ID
  number that is in neither the data you sent nor the vault was made up by the AI: the reply says so
  at the end ("[Swaparang check: ... is not in the data you sent. The AI may have made it up.]") so
  nobody acts on it. Amounts, dates, times and example addresses are not flagged. Every non-streamed
  reply has an `x-swaparang-reply-check` header (`ok`, or what was fixed and flagged). Only
  prompt text and spreadsheet data are handled in an attached workbook. Its charts and pictures are not
  read, sent or changed: the reply ends with a line asking you to update them in your system, and has an
  `x-swaparang-notice: charts-images-not-handled` header.
  `SWAPARANG_REPLY_NOTE=off` keeps the check but leaves the note out (`REPLY_NOTE` in the Oracle
  bundle's `.env`).
- **Stuck agents:** when a tool call fails in a known way (a quoted program path in PowerShell without
  `&`, a program whose output the harness's sandbox won't let it capture, a console that can't print a
  character, a workbook open in Excel), the gateway adds a short note
  to the result that says how to fix it. From the third identical failure it tells the AI to change the
  command, and after 8 it ends the turn with a message instead of calling the AI service again
  (`SWAPARANG_LOOP_STOP`, `off` for never, `LOOP_STOP` in the Oracle bundle's `.env`).
- **Commands that cannot run:** PowerShell needs `&` before a quoted program path. When the AI leaves it
  out of a `pwsh` or `powershell` tool call, the gateway puts it in, so the agent does not repeat a
  command that can only fail. Nothing else in a command is changed. `SWAPARANG_FIX_COMMANDS=off`
  leaves commands as written (`FIX_COMMANDS` in the Oracle bundle's `.env`).
- **Decimals stay exact:** the digits after a decimal point (`0.9073569482288828`) are not taken for a
  card, phone or PIN code, so shares and averages reach the AI as they are.
- **Long chats stay quick:** the masked form of each message is kept in memory and used again, and a
  message is checked again only when something learned since could be in it.
- **Readable paths:** in a file path, user names, project names and document names get stand-ins;
  ordinary program folders and scripts (`python\python.exe`) stay as they are.
- **First token:** streamed calls in the traffic view show how long the AI service took to send its
  first token (text, reasoning or a tool call), next to the Swaparang time and the full reply time.
- **Each request is listed** in the window (values hidden, time), and blocked requests say why.
- **Check it:** `swaparang-gateway check` tests the decision model on its own, each service on its
  own (one short message), then both together: it shows the message, exactly what the service
  received, and the reply, and fails if a private word got through. `check "your text"` tries
  your own message.
- **In a codespace:** the banner shows the codespace's address
  (`https://<codespace>-8788.app.github.dev`). Set the port to Public in the Ports tab so
  harnesses outside can call it; every request still needs the `swp_` key. Load the bundled
  decision model first: `set -a; . data/models.env; set +a; npm run gateway`.
- **Chat in a browser:** open the gateway's address (e.g. `http://127.0.0.1:8788`, or the
  codespace URL) and paste your `swp_` key. Under each reply, "What <service> saw" shows the
  message with stand-ins, exactly as the service received it.
- **Commands:** `swaparang-gateway add` (another service, or replace one), `list`,
  `new-key <name>` (the old local key stops working), `remove <name>`, `forget <word>`
  (stop hiding a word that was wrongly saved as private; restart a running gateway). Options: `--port`
  (default 8788), `--host` (default 127.0.0.1, this computer only), `--dir`, `--rules`.
- **Your words:** a `swaparang-rules.md` in `~/.swaparang/gateway` (or `--rules`) is used, and the
  optional local decision model works the same as in the server (`SWAPARANG_DECISION_URL`).
- **What is stored:** the provider key encrypted with a random `gateway.key`, the local keys and
  the encrypted vault, all in that folder (mode 0600). Anyone who can read the folder can use the
  keys, so keep it to your user account.

### Custom model for typed prompts

The rules (patterns, checksums, name scanner) catch structured data and most names. A typed
prompt can still hold things only a model notices: a lower-case or accented name ("zoë
ångström-lindqvist"), a nickname, a small company, a home town. Plug in your own model and it
checks every message first. Whatever it finds is added to the vault, then cloaked everywhere it
appears with consistent fakes. It applies to the OpenAI-compatible gateway, the Anthropic
Messages API, both MCP servers (free text) and the workbench question.

```bash
# any OpenAI-compatible chat model: Ollama, LM Studio, vLLM, your fine-tune
SWAPARANG_TEXT_MODEL_URL=http://localhost:11434/v1
SWAPARANG_TEXT_MODEL=llama3.2:3b

# or your own NER service (Presidio analyzer, GLiNER, spaCy...): POST {"text": ...}
SWAPARANG_TEXT_MODEL_KIND=ner
SWAPARANG_TEXT_MODEL_URL=http://localhost:5002/analyze
SWAPARANG_TEXT_MODEL_MIN_SCORE=0.4
```

- **Adds, never removes.** The model can only add values to cloak. Each span must appear
  word for word in the message; anything else is ignored, so a confused or manipulated model can
  only over-mask.
- **Stays local.** The model sees the message before it is cloaked, so it must run on this
  machine or a private network (localhost, a Docker service name, 10/8, 172.16/12, 192.168/16).
  Set `SWAPARANG_TEXT_MODEL_ALLOW_REMOTE=1` only for a host you trust with raw prompts.
- **If it fails:** the rules still cloak the request. Set `SWAPARANG_TEXT_MODEL_REQUIRED=1` to
  refuse requests (HTTP 503) instead.
- **Fast enough for chat:** results are cached per message, so the history a chat resends each
  turn isn't checked again. Long texts are split into chunks of about 6,000 characters.
  `SWAPARANG_TEXT_MODEL_TIMEOUT_MS` defaults to 20000.
- **Formats accepted:** OpenAI-compatible JSON answers (including reasoning models that answer
  in `reasoning_content`), Presidio `[{entity_type,start,end,score}]`, `{entities:[{label,start,end}]}`
  and `{entities:[{text,label}]}`. Labels map to Swaparang types (PERSON → name, ORG → company,
  ID/SSN/passport → national ID); unknown labels are still cloaked.

Measured with Qwen 3.5 9B in LM Studio: it found every name, company, city and passport number
the rules missed in the test prompts, in 1 to 2 seconds per message, and found nothing in a
prompt with no personal data.

## Terminal chat: swaparang-chat

`swaparang-chat` is a chat harness for the terminal with Swaparang built in. No server is needed:

- **Your messages are cloaked on your machine.** Swaparang's rules run first. Then an optional local
  decision model judges each word the rules left alone.
- **Files go through Swaparang's own MCP tools,** run in the same process on the same vault, so the
  fakes in your messages match the fakes in your files.
- **Replies come back with the real values restored.** The provider only ever sees stand-ins.

```bash
npm run build
LLM_API_KEY=... node dist/chat-cli.js --base-url https://api.deepseek.com --model deepseek-chat   --decision-url http://localhost:1234/v1 --decision-model qwen/qwen3.5-9b --root ./exports
```

Inside the chat:

| Command | What it shows |
|---|---|
| `/cloaked` | Your last message and the reply exactly as the provider saw them |
| `/why` | Each word the decision model judged: P(personal), kind, method and time |
| `/tools` | The Swaparang tools the model can use |
| `/stats` | Totals and the decision method in use |
| `/reset` | Starts a new conversation; the vault and its fakes stay |

Use `--prompt` (repeatable) and `--transcript out.md` to run it without typing, for example in tests.

**The decision model works like SemIf / OpenJev.** Each word gets a yes/no question first: is it
a person's name or nickname, or a personal detail about someone? Only for a yes comes a second
question: which kind (an address or home area, a person's name, an organisation tied to a person,
an ID, or a contact detail). The kind picks the shape of the stand-in.

- **Why two questions:** one question with all six options made `qwen2.5:3b` call every ordinary
  word personal (19 of 19 in `eval/decision/cases.json`: Mumbai, Kubernetes, Jira). Small models
  rarely pick the last option and lean towards "B". With yes/no, and "yes" as option B, it flags 5
  of 19 and misses none at the default cut-off of 0.3. A personal word costs two calls.
- **Which model:** `gemma4:e2b-it-qat` (Google's 4-bit build of Gemma 4 E2B), measured against
  `qwen2.5:3b` and five other small models on the four sets in `eval/decision` (184 personal words,
  134 ordinary ones), with the hints below, at the cut-off of 0.3:

  | Model | Personal words missed | Ordinary words flagged | One question, 4 ARM cores |
  |---|---|---|---|
  | `gemma4:e2b-it-qat` | 1 | 20 | about 1.0 s |
  | `qwen2.5:3b` | 2 | 40 | about 1.2 s |

  The question's wording matters as much as the model. Asked "a specific private individual?",
  Gemma 4 answered no to plain first names (22 of 93 missed); asked "a person's name or a personal
  detail?", it missed none. Gemma 3 4B, Nemotron 3 Nano 4B, Nemotron 3.5 Bolt and Qwen 3.5 4B were
  slower on this CPU (5 to 14 s a word) or missed more. Rerun with `eval/decision/bench-prompts.mjs`
  (wordings) and `bench-qwen.mjs` (both questions) after changing the model or the questions.
- **Hints before the model:** the words just before a candidate settle three cases with no model
  call: a home area ("lives in X", "moved to X", "flat in X"), an organisation of theirs ("works at
  X", "banks with X", "her doctor at X") and a reference code (capitals then 4+ digits). The model
  reads "works at HDFC" as the bank. On the larger generated set (`make-cases.mjs`) this took missed
  personal words from 14 of 93 to 2 (dev) and from 4 of 54 to 0 (held out). Ordinary words still
  flagged: about a third, mostly famous people and job titles; add the ones you use to Keep.

- **Which words it is asked about:** capitalised runs, words with letters beyond ASCII ("bjørn",
  "ångström-lindqvist"), the words after cues such as "ask", "for", "neighbour" or "mrs.", and
  letter-digit codes.
- **How it answers (`--decision-method`):**
  - `logprobs` reads the option probabilities in one step. It needs a server that returns them
    (llama.cpp `llama-server`, vLLM, OpenAI).
  - `json` has the model write the probabilities as JSON. It works on any chat server.
  - `auto` (the default) tries `logprobs` once, then switches to `json` for good if the server
    returns none.
  Reasoning models are asked not to think (`reasoning_effort: "none"`). Without that, a thinking
  model in LM Studio used up its token budget thinking and returned no answer.
- **If it fails on one word,** that word is cloaked anyway. If the model gives no answers at all,
  the message is cloaked by the rules only, and the chat says so.
- **It must be local.** The decision model reads your message before it is cloaked, so it must run
  on this machine or a private network. Pass `--allow-remote-decision` only for a host you trust.

Measured with Qwen 3.5 9B in LM Studio (JSON method: LM Studio returns no logprobs), on three
synthetic prompts:
- The decision model cloaked every name, bank, town and passport number the rules missed
  ("Oluwaseun Adebayo-Okafor", "bjørn", "haruka watanabe-sato", "Kestrel Savings", "Kyoto",
  "TR4471920").
- It kept the ordinary words ("open", "Use", "Keep", "Pending KYC").
- Each word took 0.4 to 1.9 seconds. The words of one message are judged in parallel.

### The decision model in the gateway, MCP and the workbench

The same decision model checks typed text everywhere else when it is set in the environment: the
OpenAI-compatible gateway, the Anthropic Messages API, the remote MCP server at `/mcp`, the local
MCP server (`swaparang-mcp`, free text in files and tool results) and the workbench question. It works
alongside the text model above; with both set, what either finds is cloaked.

```bash
SWAPARANG_DECISION_URL=http://localhost:11434/v1   # any OpenAI-compatible server, on this machine
SWAPARANG_DECISION_MODEL=qwen2.5:1.5b
```

| Variable | Default | What it does |
|---|---|---|
| `SWAPARANG_DECISION_METHOD` | `auto` | `logprobs`, `json` or `auto`, as `--decision-method` above |
| `SWAPARANG_DECISION_THRESHOLD` | `0.3` | Cloak a word when P(personal) is at least this |
| `SWAPARANG_DECISION_MAX_WORDS` | `15` | Candidate words judged per text, likeliest first; the rest are left to the rules. The Oracle server setup (`deploy/oracle`) uses 40, with 25000 ms and 80 characters for the two settings below |
| `SWAPARANG_DECISION_TIMEOUT_MS` | `30000` | Time allowed per word |
| `SWAPARANG_DECISION_BUDGET_MS` | `15000` | Time allowed for all the words of one text. Words not judged by then are cloaked as names (or IDs when they have digits); questions already with the model finish and their answers are used next time |
| `SWAPARANG_DECISION_CONCURRENCY` | `4` | Questions sent to the decision server at once |
| `SWAPARANG_DECISION_EXCERPT_CHARS` | `160` | Characters of text shown each side of a word. Fewer is faster on a small CPU; more gives the model more to go on |
| `SWAPARANG_MAX_TEXT_CHARS` | `2000000` | Most characters of text in one chat request, all messages together (images and attached spreadsheets don't count). More gets HTTP 413 and is not sent |
| `SWAPARANG_MODEL_SCOPE` | `user` | `user`: the decision and text models read only what the person typed (user messages). `all`: system prompts, tool output and attachments too (slower). Your rules and the built-in patterns always read everything |
| `SWAPARANG_DECISION_KEY` | | API key for the decision server, if it needs one |
| `SWAPARANG_DECISION_ALLOW_REMOTE` | off | Allow a server that is not on this machine or a private network |
| `SWAPARANG_DECISION_REQUIRED` | off (on in `deploy/oracle`) | Refuse the request or text file (HTTP 503, or an MCP tool error) when the model gives no answers, instead of using the rules alone |

Swaparang won't start if `SWAPARANG_DECISION_URL` is set without `SWAPARANG_DECISION_MODEL`, or points to a
remote host without `SWAPARANG_DECISION_ALLOW_REMOTE=1`. Results are cached per text, so a chat's
history is not judged again each turn.

Each question carries only the text around the word (160 characters each side by default), not the
whole message, and puts the fixed part (the options) first, so a local server that keeps the start
of the previous prompt (Ollama, llama.cpp) reads only the new part. Answers are remembered by word
and surroundings, with digits ignored: text that comes back in every request, like a harness's
system prompt with its clock, is judged once, not every turn. In a codespace, `start.sh` keeps
Ollama's models loaded for 24 hours (`OLLAMA_KEEP_ALIVE`) and loads the decision model at start. A capitalised word that is an
ordinary word ("Current", "Use", or one the same text also uses in lower case) is not asked about.
When a reply shortens a stand-in name to its first name or surname ("Hi Nikhil,"), it is restored
to the real one as long as it points to one person in the request the reply answers.

## Your own rules: one file, no code

**The easy way: the "Your words" box at the top of the web app.** Type one word or name per line
in four boxes (Always hide, Never hide, Stop if a message contains, Notes for the checker) and
press Save. Swaparang uses them at once, no restart. "Try it" shows exactly what the AI would receive
for a message before you send anything. Only admins can change the words; everyone else can see
and try them. Saved words go to `swaparang-rules.md` next to the vault (or `SWAPARANG_RULES_FILE`), and
"Download as file" / "Load from file" move them between machines. Without a vault path they last
until restart.

**Or write the file yourself** in plain Markdown (or JSON) and point Swaparang at it. Start from
[examples/swaparang-rules.md](examples/swaparang-rules.md):

```markdown
## Hide
- Project Falcon
- Acme Holdings (company)
- /EMP-\d{5}/ (id)

## Keep
- Northwind

## Block
- internal only

## Guidance
Village names in our data are home addresses.
```

| Section | What Swaparang does |
|---|---|
| **Hide** | Always replaces these with consistent fakes before anything is sent, and puts the real values back in replies. Whole words, any case. A type in brackets (name, company, address, city, email, phone, id) picks a fitting fake; `/.../` is a pattern. No model needed. |
| **Keep** | The local text and decision models never hide these words (your product names, for example). The built-in rules for emails, phone numbers, IDs and so on still apply. |
| **Block** | Refuses requests and data that contain these (HTTP 422 in the gateway, an error in MCP, "Not sent" in `swaparang-chat`). |
| **Guidance** | Given to the local text and decision models with every check, as notes from the data owner. Keep it to a few sentences. |

```bash
SWAPARANG_RULES_FILE=./swaparang-rules.md npm start                                    # gateway, Anthropic API, MCP at /mcp, workbench
SWAPARANG_RULES_FILE=./swaparang-rules.md node dist/mcp-cli.js --root ./exports        # local MCP server
node dist/chat-cli.js --rules ./swaparang-rules.md --base-url ... --model ...      # terminal chat
```

The same rules in JSON: `{"hide": ["Project Falcon", {"term": "Acme Holdings", "type": "company"}],
"keep": ["Northwind"], "block": ["internal only"], "guidance": "Village names ... addresses."}`.

- **Headings are forgiving:** "Always hide", "Never hide", "Instructions" and similar work too.
  Anything outside the four sections is ignored, so the file can explain itself.
- **Mistakes stop Swaparang at startup** with the file and line, for example a broken pattern or an
  empty file, instead of running without your rules.
- **Where it applies:** typed text in the gateway, the Anthropic API, `swaparang-chat` and the workbench
  question, and free text in MCP (text files, tool results). Spreadsheet columns keep using the
  column rules. Restart Swaparang after editing the file by hand (saving from the web app needs no
  restart).

## MCP server: Swaparang inside Claude Desktop, Cursor and other agents

`swaparang-mcp` runs Swaparang as a local MCP server over stdio. It has two jobs:

- **File tools.** `swaparang_file` reads a spreadsheet or text file from a folder you share and gives the model a version with fake names, emails, phones, IDs and amount ranges. `reveal_to_file` saves text the model wrote (a report, a letter, a CSV) to a local file with the real values put back. The real values are never sent to the model.
- **Proxy mode.** Wrap any other MCP server (a database, CRM or file server). Its tools keep their names. Before each call, Swaparang turns any fake values in the model's arguments back into real ones, so the wrapped server gets real data. Every result is checked by the guardrails (indirect prompt injection, secrets, exfiltration links) and cloaked before the model sees it. JSON rows are cloaked column by column, the same way as spreadsheets.

```powershell
npm run mcp -- --root ./data-to-share
npm run mcp -- --root ./data-to-share --profile HIPAA,GDPR --audit audit.jsonl --deny-tools "delete_*" -- npx -y @modelcontextprotocol/server-postgres postgresql://localhost/crm
node examples/mcp-demo.mjs   # what the model sees vs what the wrapped server gets
```

Claude Desktop (`claude_desktop_config.json`), after running `npm run build`:

```json
{
  "mcpServers": {
    "swaparang": {
      "command": "node",
      "args": ["/path/to/swaparang/dist/mcp-cli.js", "--root", "/path/to/your/data",
               "--", "npx", "-y", "@modelcontextprotocol/server-postgres", "postgresql://localhost/crm"]
    }
  }
}
```

Claude Code: `claude mcp add swaparang -- node /path/to/swaparang/dist/mcp-cli.js --root /path/to/your/data`

Notes:

| Topic | Behaviour |
|---|---|
| Vault | Encrypted at `~/.swaparang/mcp/vault.enc`, separate from the web app's vault. Override with `--vault` or `SWAPARANG_MCP_VAULT`. The key comes from `SWAPARANG_MCP_PASSPHRASE`, or a random `vault.key` saved next to the vault. The same person always gets the same fake across files, tools and restarts. |
| Shared folders | Only folders named with `--root`. Paths are resolved with symbolic links followed, so `..` or a link cannot reach outside them. `reveal_to_file` will not overwrite a file unless asked to. |
| Guardrails | The built-in rules for the "data" scope. Use `--guardrails guardrails.json` (the web app's format) for your own rules, or `--no-guard` to turn them off. |
| Not cloaked | Images, audio and binary resources from the wrapped server are withheld unless you pass `--allow-images`. Resource URIs are passed through unchanged. The wrapped server's resources and prompts are not proxied yet. |
| Environment | The wrapped server inherits the environment, minus every `SWAPARANG_*` variable. |

One-way by design: in chat the model's answers stay in fakes, because MCP has no step that decodes a reply before the user sees it. Use `reveal_to_file` for output with real values, or the gateway if your app needs replies decoded automatically.

### Controls for organisations

| Control | How |
|---|---|
| Compliance profiles | `--profile HIPAA,GDPR,PCI_DSS` (see below). Also settable for the whole process with `SWAPARANG_COMPLIANCE`. |
| Audit log | `--audit audit.jsonl` writes one JSON line per tool call. Each line has the time, actor, tool, outcome, duration, counts of protected values by identifier type, guardrail findings, and for files the extension, size and a hash of the path. It never contains a value, a path or an argument. |
| Tool policy | `--deny-tools "delete_*,drop_*"` hides tools and refuses calls to them. `--allow-tools "get_*,search"` lets through only the tools listed. Refused calls never reach the wrapped server. |
| Read-only | `--read-only` exposes only the wrapped tools marked `readOnlyHint`, and removes `reveal_to_file`. |
| Admin policy file | `--policy policy.json` (or `SWAPARANG_MCP_POLICY`) takes the same settings as JSON: `profiles`, `roots`, `allowTools`, `denyTools`, `readOnly`, `audit`, `guardrails`, `guard`, `allowImages`, `vault`. Profiles, denied tools and read-only always add up. With `"locked": true`, the policy's folders, allowed tools, guardrails, audit file and image setting also win over any flag. |
| Compliance report | The `compliance_report` tool returns a value-free summary of what was protected this session: counts by identifier type, by regulation, and by HIPAA Safe Harbor category. |

```json
{ "locked": true, "profiles": ["HIPAA", "GDPR"], "roots": ["//fileserver/exports"],
  "denyTools": ["delete_*", "drop_*"], "audit": "//fileserver/audit/swaparang.jsonl" }
```

### Column decisions: let the user choose

Swaparang's rules classify most columns with confidence. For the rest (a short file, an odd header, a column of company or place names) the user can decide, and the decision is remembered:

| Tool | What it does |
|---|---|
| `inspect_file` | Lists each column with the detected type, how sure Swaparang is, how it will be handled, and the shape of its values (`Aaaaa Aaaaa`, `000-00-0000`). Real values are never returned. |
| `ask_column_rules` | Asks the user directly with a form in their app (MCP elicitation): one choice per unsure column, either **Hide**, **Keep**, **Generalise** or **Remove**, plus "remember". The AI model never sees the form or the values. If the app cannot show forms, the model gets the list of columns to ask about in chat. |
| `set_column_rules` | Records choices the user made in chat: `cloak` (optionally as a type, such as `PersonName`, `City` or `CompanyName`), `keep`, `generalise` (numbers to bands, dates to years) or `remove`. |

- **Remembered per schema.** Decisions are saved by the set of column headers in `schemas.json` next to the vault (headers and decisions only), so next month's export with the same columns is handled the same way. They also apply to rows returned by a wrapped server.
- **Safe by default.** Users can always tighten. Marking a confidently detected sensitive column `keep` is refused, and so is undoing what a compliance profile requires (`--allow-keep-sensitive` or `"allowKeepSensitive": true` in the policy permits it).
- **Ask before cloaking.** `--ask-uncertain` (or `"askUncertain": true`) makes `swaparang_file` ask before cloaking a file that has unsure columns and no saved decision. If the user declines, the safe default stays: unsure columns are scanned cell by cell and flagged in the result.

Column names are read as words, so spellings that aren't on any list still count: `Emp No`, `E.Code` and `STAFF #` are employee IDs, `D.O.B` a birth date, `Net Pay` a salary. An identifier Swaparang can't name (`Loan No`, `Folio Ref`) is hidden when its values look like codes; codes of things and places (`Order No`, `State Code`) stay readable.

### Local model as a second opinion

`--classifier lmstudio:google/gemma-4-e4b` (or any OpenAI-compatible base URL) sends **only the unsure columns** to a local model. For each one it sends the header, the rules' guess, the shape of the values and their counts; with `--classifier-samples`, up to 5 sample values too, which is allowed only for an endpoint on this machine. The model can only tighten: a column it calls sensitive is cloaked as the type it names, and a column it calls safe keeps the rules' handling. A checksum-validated match, such as an IBAN or PAN, keeps its type whatever the model says. Answers use structured JSON output, so thinking models work too.

Measured with `npx tsx scripts/eval-column-classifier.ts --model google/gemma-4-e4b` on 48 labelled columns (29 sensitive) in 6 synthetic files:

| Metric | Rules | + local model (shapes) | + local model (samples) |
|---|---|---|---|
| Real sensitive values left after cloaking | 0 | 0 | 0 |
| Sensitive columns with the right type | 86% | **93%** | **93%** |
| Non-sensitive columns kept readable | 89% | 89% | 89% |
| Model time (35 unsure columns, 6 files) | – | 9.3 s | 10.4 s |

The model fixes types the rules get wrong: `PATIENT_NM` becomes a name instead of a generic token, and `EMP NO` an employee ID instead of a postcode. Correct types give realistic fakes, which helps answer quality. It adds about 1–2 s per file, and only for files that have unsure columns. It cannot loosen over-masked columns, such as a date column the rules took for an ID: that is what `set_column_rules` / `ask_column_rules` are for.

## Identifiers and compliance profiles

Swaparang detects around 60 identifier types for 15 regulations. The catalogue lives in [src/identifiers.ts](src/identifiers.ts): adding an identifier means adding one entry there. Each entry has:

- **A detector.** A pattern plus the scheme's own checksum (Luhn, mod 11, mod 97, ISO 7064 and others). Shapes that are not distinctive on their own also need a keyword just before the value: `BSN:`, `MRN`, `member ID`, `routing`.
- **Column header aliases.**
- **A format-preserving fake** that has a valid check digit. Where a scheme reserves numbers that are never issued, the fake uses them, so a fake can never be a real person's number: NHS `999…`, NINO `TN…`, SSN group `00`, ABA `0…`, French NIR department `99`, Italian codice fiscale municipality `Z…`.

| Area | Identifiers |
|---|---|
| HIPAA (all 18 Safe Harbor categories) | Names; addresses, cities and ZIP codes; dates of birth, admission, discharge and death (cut to the year); ages over 89 (shown as `90+`); phone and fax numbers; email; SSN and ITIN; MRN; health plan, member and Medicare MBI numbers; account numbers; licence and certificate numbers; VIN and plates; device IDs (IMEI, MAC, serials); URLs; IP addresses (v4 and v6); biometric columns; other unique IDs. Also NPI and DEA numbers. |
| GDPR / UK GDPR | German Steuer-ID, French NIR, Italian codice fiscale, Spanish DNI and NIE, Dutch BSN, Polish PESEL, Belgian national number, Swedish personnummer, Danish CPR, Finnish HETU, Irish PPSN, Portuguese NIF, EU/UK VAT numbers, IBAN, UK NINO, NHS number and UK postcodes. Online identifiers (UUID cookie, session and device IDs) and Article 9 special-category columns (religion, ethnicity, health, sexual orientation, union membership, biometric, genetic) are always suppressed. |
| Americas | US SSN, ITIN, EIN, routing numbers, ZIP and ZIP+4, North American phone numbers; Canadian SIN and postal codes; Brazilian CPF and CNPJ; Mexican CURP and RFC. |
| Asia-Pacific, Africa, Middle East | Australian TFN, Medicare and ABN; Chinese resident ID; Japanese My Number; Korean RRN; Singapore NRIC and FIN; South African ID; UAE Emirates ID. |
| India (DPDP) | PAN, Aadhaar, GSTIN, IFSC, UPI, voter ID (EPIC), ABHA, driving licence. |
| Payments (PCI DSS) | Card numbers, expiry dates and CVV / CVC. Security codes are always suppressed. |

Every identifier is always detected. A profile adds what its regulation asks for on top:

| Profile | Adds |
|---|---|
| `HIPAA` | Every date tied to a person is cut to the year, in date columns and in free text. US ZIP codes keep only their first 3 digits. |
| `GDPR`, `UK_GDPR`, `CCPA` | UUID-shaped values are pseudonymised as online identifiers. This is off by default because most UUIDs are record keys. |
| `PCI_DSS` | Card numbers and expiry dates are suppressed instead of swapped, so the vault never holds a real card number and stays out of PCI scope. |
| `DPDP`, `LGPD`, `PIPEDA`, `APPI`, `PIPL`, `PIPA`, `PDPA_SG`, `POPIA`, `AU_PRIVACY`, `UAE_PDPL` | Tag findings for reports and audit logs. `LGPD`, `PIPL` and `POPIA` also suppress special-category data. |

### Wider range of fake values

Fakes are always drawn deterministically from pools, so the same person keeps the same fake. To widen the pools:

- **Built-in locales.** `SWAPARANG_FAKE_LOCALES=in,us,gb,de,fr,es,it,nl,br,mx,jp,cn,kr,ar,za,au`, or `global` for all of them. The default `in` keeps the current Indian pools.
- **More from a local model.** `npx tsx scripts/expand-fake-pools.ts --model <LM Studio model id> --locales de,br --per 60 --out data/fake-pools.json` asks the model only for invented names, streets, towns and company names. No real value is ever sent. The output is cleaned (letters only, deduplicated); then set `SWAPARANG_FAKE_POOLS=data/fake-pools.json`.

A model is never asked to make up a fake for each value as it arrives. That would send the real value to the model, add a model call to every request, and break the "same person, same fake" rule that decoding depends on.

## Rust Engine Side-by-Side

```bash
cargo test --manifest-path rust-engine/Cargo.toml
cargo run --release --manifest-path rust-engine/Cargo.toml -- --bench
cargo run --release --manifest-path rust-engine/Cargo.toml
# Listens on http://127.0.0.1:8788
```

## Docker Deployment

Local, on this machine only (port 8787 on loopback):

```bash
docker compose up --build -d
```

## GitHub Codespaces: try it in the browser

The repository has a dev container. On GitHub, choose **Code > Codespaces > Create codespace on
main**. When the codespace opens:

- Dependencies are installed and the project is built.
- Swaparang starts in a terminal (`.devcontainer/start.sh`) and port 8787 opens in your browser.
- The port is **private**: only you, signed in to GitHub, can reach it.
- Swaparang allows its own forwarded address (`<codespace>-8787.app.github.dev`) and no other, and
  trusts the Codespaces HTTPS proxy, so login cookies are `Secure`.
- The Gateway page, the connector URLs and OAuth sign-in use that forwarded address (the proxy
  hides it from the request). Set `SWAPARANG_PUBLIC_URL` to use another one.
- Data stays in `data/` inside the codespace (git-ignored). The vault passphrase comes from the
  `SWAPARANG_VAULT_PASSPHRASE` Codespaces secret. Without it, a random one is made once and kept next
  to the vault.

Optional Codespaces secrets (GitHub > Settings > Codespaces > Secrets): `SWAPARANG_ADMIN_USER`,
`SWAPARANG_ADMIN_PASSWORD`, `SWAPARANG_VAULT_PASSPHRASE`, `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `LLM_API_KEY`.

Ways to use it:

| From | How |
|---|---|
| Your browser | The forwarded URL. GitHub sign-in protects it. |
| Apps on your PC (gateway, Claude Code) | `gh codespace ports forward 8787:8787`, then use `http://localhost:8787/v1` with a `swp_` key |
| MCP over stdio | Run `node dist/mcp-cli.js` or `node dist/chat-cli.js` in the codespace terminal |
| Claude.ai or ChatGPT connectors | These need a **public** port, so the server is reachable from the internet and only Swaparang's own login, OAuth and keys protect it. Use it for short tests only. |

Limits:

- **Codespaces is for development, not hosting.** A codespace stops after a period of inactivity
  (30 minutes by default) and is deleted after a period unused. For a service that stays up, use
  the Oracle bundle below.
- **Hours count against your plan's monthly Codespaces quota.** A 2-core machine uses two core-hours
  per hour.
- **Codespaces machines have no GPU.** Local models run on CPU, so choose a 4-core or larger
  machine and a small model. `bash .devcontainer/models.sh` installs Ollama, pulls `qwen2.5:1.5b`
  and `nomic-embed-text` (about 1.3 GB) and writes `data/models.env`; after a restart of the
  `swaparang` terminal, the workbench (LM Studio provider), V2 embeddings, the injection guard, the
  decision model for typed text and the column classifier use them. For speed, point the gateway at a provider instead.

## Oracle Cloud Free Tier: hosted, metered test service

[deploy/oracle](deploy/oracle) runs everything on one **Always Free Ampere A1** VM (ARM64, 4 OCPU, 24 GB RAM):

| Service | Role |
|---|---|
| `caddy` | The only thing reachable from outside: HTTPS on 80/443 with automatic Let's Encrypt certificates. |
| `cloak` | The web app, the OpenAI-compatible gateway (`/v1`), remote MCP (`/mcp`) and per-key metering. |
| `ollama` | Small open models on the CPU. `llama3.2:3b` is the gateway's default chat model for testing and also the column classifier, `qwen2.5:1.5b` runs the injection guard, `nomic-embed-text` provides embeddings, and `qwen2.5:3b` is the decision model for typed prompts (`DECISION_MODEL`; leave it empty to turn it off). About 5.2 GB to download. Models stay loaded for 24 hours after their last request (`OLLAMA_KEEP_ALIVE`). |
| `ollama-pull` | Runs once: downloads the models in `CHAT_MODEL`, `GUARD_MODEL`, `EMBED_MODEL`, `DECISION_MODEL` and `EXTRA_MODELS`, loads the decision model so the first prompt doesn't wait for it, then exits. |

**1. Create the VM.**
- In the OCI console, go to Compute → Instances → Create: shape `VM.Standard.A1.Flex` with 4 OCPU and 24 GB, image Ubuntu 22.04 or 24.04 (aarch64), and add your SSH key.
- In the VCN's security list, add ingress rules for TCP 80, TCP 443 and UDP 443 from `0.0.0.0/0`.

**2. Install.** Copy this repository to the VM (`git clone` or `scp -r`), then:

```bash
cd Superharness/deploy/oracle
sudo bash setup.sh                                # HTTPS at <public-ip>.sslip.io
sudo bash setup.sh swaparang.example.com you@example.com   # or your own domain (DNS A record -> VM public IP)
```

On any other Linux host that already has Docker, run `SKIP_INSTALL=1 bash setup.sh <domain>`: it skips installing Docker and the firewall rules.

The script:
- installs Docker from Ubuntu's repositories;
- opens 80/443 in the VM's iptables (Oracle's Ubuntu images block them);
- writes `.env` with fresh secrets and a one-time admin password (printed once);
- builds and starts the stack, then pulls the models.

**3. Use it.**
- Sign in at `https://<domain>/` and change the admin password.
- On the Gateway card, use the **Bundled local models (Ollama)** connection, which is created automatically, or add your own provider key. Then create a Swaparang key for each tester.

| Endpoint | How |
|---|---|
| `https://<domain>/v1` | OpenAI-compatible base URL. Use the Swaparang key as the API key. |
| `https://<domain>/mcp` | Remote MCP (Streamable HTTP). Send the header `Authorization: Bearer swp_...`. Each key owner has their own vault (the same fakes as in the gateway), file workspace and remembered column decisions. |
| `https://<domain>/v1/workspace/files` | Upload (`curl -H "Authorization: Bearer swp_..." -F file=@data.xlsx`), list, download (`/files/<name>`, e.g. results from `reveal_to_file`) or delete files for `swaparang_file`. |
| `https://<domain>/v1/usage` | This key's usage this month, its quota and what is left. |

Claude Code: `claude mcp add --transport http swaparang https://<domain>/mcp --header "Authorization: Bearer swp_..."`

**4. Check it.** Create a key for yourself on the Gateway card, then run the safe post-deploy check on the VM:

```bash
docker compose exec -e SWAPARANG_CHECK_KEY=swp_... cloak node scripts/post-deploy-check.mjs https://<domain>
```

From a laptop with Node 20+ and this repository: `SWAPARANG_CHECK_KEY=swp_... node scripts/post-deploy-check.mjs https://<domain>`.

- **What it needs:** only a normal key, not the admin password. It uses about 6 metered calls, sends only made-up sample data, deletes the files it uploads and never prints the key.
- **What it checks:**
  - HTTPS, the certificate, security headers and the HTTP-to-HTTPS redirect;
  - that the API, MCP and workspace refuse requests without credentials;
  - the key's quota and the models it can reach;
  - a chat round trip with values cloaked and restored;
  - remote MCP: upload, `swaparang_file` with no real values, `reveal_to_file` and download, and clean-up;
  - that metering counted the calls.
- **Inside the container it also checks** the non-root user, a writable data folder, that the secrets are set, that `SWAPARANG_ADMIN_RESET` is off, free disk space, and that the bundled models are downloaded.
- It exits with code 1 if anything fails, so it can run after every update or from a scheduler. `--no-chat` skips the chat call.

**Metering**
- Every chat request and every MCP tool call counts against the key's **monthly quota**, plus its per-minute rate limit.
- Usage is recorded per month: calls, personal values protected and bytes received.
- Keys that non-admin users create get at most `SWAPARANG_DEFAULT_MONTHLY_QUOTA` (default 1,000). Admins choose any quota when they create a key, or change it later with the **Quota** button on the Gateway card.
- A key that runs out gets HTTP 429 (`insufficient_quota`) until the 1st of the next month.
- `data/vault/mcp-audit.jsonl` keeps a value-free line per MCP call.

**Tested locally** (the full stack on x86 with Docker; the ARM64 image built and started under emulation):

| Check | Result |
|---|---|
| HTTPS through Caddy | 200, HSTS header present, HTTP redirects to HTTPS |
| Gateway chat via `llama3.2:3b` | 3 values replaced and restored; about 7 s streamed, about 19 s non-streamed (first call includes model load) |
| Remote MCP `swaparang_file` on a 4-row patient file | Names, MRN and dates cloaked. The Insurer column was cloaked consistently by the classifier. Notes kept their words, with the doctor's name swapped. About 4–14 s. |
| Injection guard via `qwen2.5:1.5b` | Paraphrased attack blocked (score 1.0); harmless question passed; about 2 s |
| Metering | Chat and MCP calls, protected values and bytes counted; remaining quota correct |

**Why the classifier uses the 3B chat model**
- `qwen2.5:1.5b` either copied the hints back or marked every column sensitive.
- `llama3.2:3b` got name, insurer and category columns right.
- Columns averaging 3.5 or more words per value, such as notes, always keep the cell-by-cell scan, whatever the model says (unless it names a street address). Turning a whole free-text column into tokens would wipe its content, and a wrong "name" verdict would teach the owner's vault to swap ordinary words.

**Production readiness** (43 checks against the full stack over HTTPS, all passing)

| Area | What was verified |
|---|---|
| Transport and headers | HSTS, nosniff and no-referrer; no `X-Powered-By` or `Server` headers; HTTP redirects to HTTPS; the session cookie is `Secure`, `HttpOnly` and `SameSite=Strict`. |
| Access control | API, MCP and workspace all refuse requests without a session or key. A foreign `Host` header never reaches the app. A cross-site `Origin` is refused. Five wrong passwords lock that account for a minute. The bad-key throttle is per real client IP (Caddy is the one trusted proxy), so a spoofed `X-Forwarded-For` doesn't bypass it. |
| Tenant isolation | Users can't list, download or read each other's files, can't decode each other's fakes, and can't reuse another key's MCP session. |
| Input safety | Path traversal is refused. Uploads over 50 MB are refused. Malformed requests return clean errors with no stack traces. Each key can hold at most 20 MCP sessions. |
| Container and dependencies | Swaparang runs as the unprivileged `node` user. `npm audit` reports 0 vulnerabilities (zod 4.6.7; uuid pinned to 11.1.1 via an override). Docker logs rotate at 10 MB × 3, and the audit log rotates at 20 MB. |
| Reliability | 40 concurrent MCP calls with no errors or leaks (p50 0.8 s, p95 1.2 s on this PC). Metering stays exact under concurrency. A 20,000-row file is cloaked in about 11 s, with Swaparang using about 210 MB of memory. After a restart, keys, usage (saved on shutdown) and fakes are unchanged. If Ollama is down, chat returns a clean 502 and MCP still cloaks files. |
| Erasure | Deleting a user removes their keys, vault, saved column decisions and workspace files. |

**Known limits before real customer data**
- **Single VM.** Login sessions and MCP sessions live in memory, so a restart signs users out and clients reconnect. Stores are JSON files, fine for a pilot with tens of users, but there is no high availability or horizontal scaling.
- **Backups:** `deploy/oracle/backup.sh` makes a daily archive encrypted to your own GnuPG key; `scripts/pull-backup.sh` copies it off the server and tests the restore. Setup in [deploy/oracle/README-backups.md](deploy/oracle/README-backups.md).
- **Pin `OLLAMA_IMAGE`** to a specific version for reproducible deploys. `latest` is the default.
- **CPU models are slow.** Replies take seconds and a 3B model is weak at judging columns in short files; unsure columns are flagged for the user. Use a provider key or a GPU for real workloads.
- **Addresses and passwords in files are found by rule, not by a model** (the models read typed text). On 45 made-up examples the rules had not seen (`eval/rules/final.mjs`), they hid 18 of 25 street addresses and 16 of 20 passwords, and changed 3 of 30 ordinary sentences. Some of those misses were fixed afterwards, so a rerun scores higher; expect about the first figures on new text.
- **The second step at sign-in is optional.** Each password account can turn it on under **Users & account**: a code from any authenticator app
  (TOTP), with ten single-use recovery codes. Nothing forces admins to, and the users list shows who has. The secret is stored encrypted with the
  gateway secret. Swaparang keys don't ask for it, and accounts that sign in through a provider use that provider's own second step.
- **Monitoring:** `.github/workflows/uptime.yml` checks `/healthz` (public, no details), the home page, the MCP sign-in metadata and the certificate every 15 minutes; a failed run emails you. Set the `SWAPARANG_URL` repository variable.
- **Legal pages:** `/privacy`, `/terms` and `/dpa` are drafts filled from `SWAPARANG_LEGAL_*`; they show a Draft notice until the operator and contact are set. Have them reviewed by a lawyer.
- **Tested on x86.** The ARM64 image was only built and started under emulation, so run `scripts/post-deploy-check.mjs` on the real A1 VM after the first deploy.
- **A forgotten admin password** is recovered with `SWAPARANG_ADMIN_RESET=true` for one restart, which also turns off that admin's second step (see `.env.example`).

**What to expect from the free VM**
- On 4 ARM cores, a 3B model answers at roughly 8–12 tokens per second and the 1.5B guard and classifier at about twice that. That's fine for testing; use a provider key on the Gateway card for production speed.
- The decision model asks about each word the rules didn't catch: yes/no, then the kind for a yes. Answers are remembered, so a system prompt that comes back with every request is judged once. Words not answered within `DECISION_BUDGET_MS` (15 s) are cloaked. If ordinary words get cloaked, raise `DECISION_THRESHOLD` (default 0.3; for example 0.6) in `.env` and run `docker compose up -d`. Measured on the A1 VM with `qwen2.5:3b`: about 1 s per ordinary word and 2.3 s per personal word (`eval/decision/`). After a reboot, the first prompt also waits for the model to load.
- Only `SWAPARANG_DOMAIN` is accepted as a host name. The app, Ollama and the vault are never exposed directly.
- Data lives in `deploy/oracle/data/vault`: encrypted vaults, keys, usage, workspaces and the audit log. Back it up with `.env`; without `SWAPARANG_VAULT_PASSPHRASE` the vaults cannot be opened.
- Updating: `./deploy.sh <full commit id>` in `deploy/oracle` backs up, builds, starts and checks the app, goes back by itself if the new version isn't healthy, and clears old build data. `./deploy.sh rollback` returns to the previous version.

### Behind Cloudflare (optional)

If the domain's DNS is on Cloudflare, turn on the proxy (orange cloud) for the Swaparang hostname to get Cloudflare's DDoS protection, WAF and bot filtering in front of the VM:

1. The `Caddyfile` already trusts Cloudflare's published IP ranges and reads the visitor's address from `CF-Connecting-IP`, so per-visitor limits keep working behind the proxy. Requests from anywhere else can't set that header.
2. In Cloudflare, set **SSL/TLS → Full (strict)**. Caddy keeps its Let's Encrypt certificate; renewal over HTTP still works through the proxy.
3. Optional: **Turnstile** before guest sandboxes. Create a Turnstile widget for the hostname and set `SWAPARANG_TURNSTILE_SITE_KEY` and `SWAPARANG_TURNSTILE_SECRET` in `.env`. Most visitors see nothing; a suspicious one gets one click.
4. Then lock the VM: in the security list, allow 80/443 only from [Cloudflare's ranges](https://www.cloudflare.com/ips/) and SSH only from your own address.

Cloudflare limits to keep in mind (Free plan): uploads up to 100 MB (the same as Caddy's limit), and a reply must start within 125 seconds or Cloudflare returns error 524. Streamed replies start at once.

## Sign in with an identity provider (OIDC)

Swaparang's own accounts (username and password) always work. You can also let people sign in through an
OpenID Connect provider. The free, open-source choice is **Keycloak** (a CNCF project). Auth0, Okta,
Entra ID, Google, Authentik and Zitadel work the same way. When it is set up, the sign-in screen and the
remote MCP connector's sign-in page (`/oauth/authorize`, used by Claude, ChatGPT and other MCP clients)
both show **Sign in with SSO**. Connector tokens and Swaparang keys then belong to that person, with their
own vault, traffic and quotas.

- **The first sign-in creates a Swaparang account** with the role `user` and a free username taken from the
  provider. The account is linked by the provider's issuer and subject, never by username or email, so a
  provider account can't take over a local one.
- **Admins** are people whose **verified** email is in `SWAPARANG_OIDC_ADMIN_EMAILS`, or who are in a group
  in `SWAPARANG_OIDC_ADMIN_GROUPS`. Groups are read from the claim `SWAPARANG_OIDC_GROUPS_CLAIM` (default
  `groups`; a dot path such as `realm_access.roles`, or Auth0's full URL claim name, also works). If
  the provider stops granting admin, the admin role it gave is taken back. An admin role given by hand stays.
- **Who may sign in at all:** `SWAPARANG_OIDC_ALLOWED_DOMAINS` (verified email domains) and
  `SWAPARANG_OIDC_ALLOWED_GROUPS` are optional limits. Use them with public providers such as Google.
- **Security:** authorization code flow with PKCE, `state` tied to the browser by a short-lived cookie,
  a `nonce`, and the ID token's signature checked against the provider's keys, along with its issuer,
  audience and expiry. `alg: none` and HMAC tokens are refused.

```
SWAPARANG_OIDC_ISSUER=https://swaparang.example.com/kc/realms/swaparang
SWAPARANG_OIDC_CLIENT_ID=swaparang-web
SWAPARANG_OIDC_CLIENT_SECRET=...               # from .env only, never in code
SWAPARANG_OIDC_ADMIN_EMAILS=you@example.com
SWAPARANG_OIDC_ADMIN_GROUPS=swaparang-admins
SWAPARANG_PUBLIC_URL=https://swaparang.example.com  # callback: <SWAPARANG_PUBLIC_URL>/api/auth/oidc/callback
```

**Keycloak on the Oracle VM:** add `keycloak` to `COMPOSE_PROFILES` in `deploy/oracle/.env`. `setup.sh`
fills in the Keycloak and client secrets. Set `SWAPARANG_OIDC_ISSUER=https://<domain>/kc/realms/swaparang` and
`SWAPARANG_OIDC_CLIENT_ID=swaparang-web`, then run `docker compose up -d`. Caddy serves Keycloak at
`https://<domain>/kc`, and it imports the `swaparang` realm (client, `swaparang-admins` group, groups claim) on first
start. Add people in the console at `/kc/admin` (bootstrap admin `KEYCLOAK_ADMIN` / `KEYCLOAK_ADMIN_PASSWORD`;
change that password there) and put admins in `swaparang-admins`. Keycloak needs about 1.5 GB of memory.

**Another provider:** register a web application with the redirect URI
`https://<domain>/api/auth/oidc/callback` and scopes `openid profile email`, then set its issuer, client
ID and secret. For Auth0, the issuer is `https://<tenant>.auth0.com` and roles come from an Action that adds a
namespaced claim (set `SWAPARANG_OIDC_GROUPS_CLAIM` to that claim name).

## Many users at once: the decision model on vLLM

On a GPU, [vLLM](deploy/vllm/README.md) serves the decision model with continuous batching, so many
users' questions are answered together instead of waiting in line. Swaparang's requests (one-letter answers
read from `logprobs`) work against vLLM as they are. The Oracle demo VM has no GPU and keeps Ollama or
llama.cpp. On a buyer's NVIDIA machine, use the `vllm` profile in `deploy/oracle` (Swaparang and vLLM on one
box) or `deploy/vllm` (vLLM on its own GPU host, reached over a private network with an API key). Set
`DECISION_CONCURRENCY` to 16-64 with vLLM.

## Licence

Source: https://github.com/arpanguria68-ui/swaparang


Swaparang is free software: you can redistribute it and/or modify it under the terms of the GNU Affero General Public License, version 3 ([LICENSE](LICENSE)). If you run a modified version as a network service, the AGPL requires you to offer its source to your users: set `SWAPARANG_SOURCE_URL` to your repository and the app links to it ("Source code", `/source`).

See [SECURITY.md](SECURITY.md) to report a vulnerability and [CONTRIBUTING.md](CONTRIBUTING.md) to contribute.
