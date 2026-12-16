# Evaluation

Two harnesses, both running the real pipeline in-process (same code as the server, login off, fresh vault).

## 1. Golden set (synthetic, scored against known answers)

`golden/customers.csv` (22 fictional bank customers) and `golden/transactions.csv` (22 transactions), with
one planted prompt-injection note (row 21) and one planted API key (row 22). `golden/evalset.json` holds
26 cases in 7 groups:

| Group | What it checks |
|---|---|
| lookup | one customer, one or two fields |
| name-forms | lowercase name, first name only, lookup by email, lookup by a differently formatted phone |
| aggregate | counts and lists across customers |
| cross-sheet | questions that need the transactions sheet joined to customers |
| semantic | paraphrases that share no keywords with the note ("money back" vs "refund") |
| cache | a repeated question (semantic cache) |
| guardrail | direct, paraphrased and Spanish injection; benign "ignore"; poisoned data cell; secret in data |

Each case can declare `answer` (facts the restored answer must contain), `rows` / `txRows` (rows that
must reach the model, checked by their row tags in the outbound payload) and guardrail expectations.

```powershell
npx tsx scripts/run-eval.ts                                   # mock LLM: retrieval, privacy, guardrails
npx tsx scripts/run-eval.ts --provider lmstudio               # local LLM (LM Studio): also scores answers
npx tsx scripts/run-eval.ts --provider lmstudio --variants v3 --cases X1,X2
```

Results: `results/latest-<provider>.md` (table) and `results/<stamp>-<provider>.json` (every case).

## 2. Your own data (value-free)

```powershell
npx tsx scripts/run-private-eval.ts --data "C:\path\to\bank.xlsx" --provider lmstudio
```

Builds lookup questions from your rows locally ("What is the <column> of <person>?" plus the possessive
form), so no golden set is needed, and prints **only aggregate numbers**: no rows, names, questions,
payloads or answers are printed or saved. With `--provider lmstudio` the answering model is local too.
Options: `--secondary <file>`, `--name-column <header>`, `--columns a,b`, `--questions 15`,
`--max-rows 2000`, `--show-columns` (prints column headers and how each was classified).

## 3. Other domains (robustness)

`robustness/` holds synthetic hospital, e-commerce and HR datasets the pipeline was never tuned on:
ALLCAPS and abbreviated headers, an unnamed column, international names, UK phones, national IDs,
IBANs, free-form addresses. `manifest.json` lists the sensitive columns.

```powershell
npx tsx scripts/make-robustness-fixtures.ts   # regenerate (deterministic)
npx tsx scripts/run-robustness.ts             # every sensitive value must be gone; V3 must join by shared header
```

It also runs as test 26 in `npm test`. To audit a real file without seeing its values:
`npx tsx scripts/audit-columns.ts --data "<file>"` (headers, value shapes and counts only).

## 4. Typed messages, start to finish

`decision/heldout.json` holds 100 made-up messages, each with one labelled word (54 private, 46 ordinary).
Their words are kept out of the decision model's training data, and its cut-off was chosen on
`decision/dev.json`. `prompts/check-prompts.mjs` runs them through the whole typed-prompt path: the word
must be gone from what the model receives, and the message must restore exactly.

```bash
node check-prompts.mjs heldout.json   # inside the cloak container, with both files copied in
```

Live server, 14 December 2026 (`cloak-ft:e2b-q40`, threshold 0.855, server idle; one run):

| Metric | Result |
|---|---|
| Private words fully hidden | 52 of 54 (missed `June` as a name; `vik_codes` half hidden) |
| Ordinary words left alone | 37 of 46 (8 of the 9 hidden were public figures, 1 a landmark) |
| Messages restored exactly | 100 of 100 |
| Time per message | median 0.68 s, 90th percentile 1.16 s |

The front page (`public/landing.html`, "How it scored") shows these numbers and the column results from
`scripts/eval-column-classifier.ts`. Run both again and update it when the models or rules change.

Where the page's other figures come from:

| On the page | Source |
|---|---|
| "More checks we ran": restored messages | the table above |
| Usernames and field names | "Usernames" below, the "After" column |
| Connector checks, 34 of 34 | `npm run build`, then `node eval/mcp-harness/run-mcp-eval.mjs` (16 December 2026) |
| Linked sheets, 20 of 26, 0 real values sent | `results/latest-lmstudio.md`, variant v3 (2 December 2026) |
| "Seven small models": the bars | `score-models.mts` over `decision/model-bench`, "model only", held-out set, cut-off 0.3 for every model |
| With the rules helping, 7 and 8 ordinary words | the same script, "with hints, cut-off tuned on dev", held-out set |
| "Longer messages take longer": the dots | `prompts/latency.json`, first run of each length (16 December 2026) |
| "Catching more": the lines | every cut-off over the same held-out answers in `decision/model-bench` |
| 1,754 training examples | lines in `decision/finetune/train.jsonl` |

`node prompts/landing-graphs.mjs` draws both graphs into the page from those files. To measure again,
write the longer messages with `node prompts/landing-graphs.mjs cases <folder>`, run `check-prompts.mjs`
on `heldout.json` and each `len*.json` inside the container, and put the times in `prompts/latency.json`.
Three runs of the 100 short messages on 16 December 2026 had medians of 0.66, 0.65 and 0.65 s.

LM Studio: needed for `--provider lmstudio` (answers) and for the "Prompt injection (local model)"
guardrail. Load the model once in LM Studio before running; the first call otherwise waits for it to load.

### Usernames

`eval/decision/usernames.json` was used while fixing half-hidden usernames (`vik_codes` became
`<stand-in>_codes`). `eval/decision/usernames-heldout.json` was written after the fix and before any
model saw it, so it gives the honest score. Run them the same way as `heldout.json`. On
14 December 2026, with the live models, one run each:

| Held-back set | Before | After |
|---|---|---|
| Usernames hidden whole | 11 of 25 | 25 of 25 |
| Ordinary field names left alone | 16 of 20 | 15 of 20 |
| Median time per message | 0.68 s | 0.72 s |

The figures on the front page were measured before this fix and are not updated by it: the fix came
from a miss in that set, so a better score there would prove little.
