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

LM Studio: needed for `--provider lmstudio` (answers) and for the "Prompt injection (local model)"
guardrail. Load the model once in LM Studio before running; the first call otherwise waits for it to load.
