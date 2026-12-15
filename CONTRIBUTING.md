# Contributing

Thanks for helping make AI safer to use with personal data.

## Ground rules

- **Synthetic data only.** Never commit, paste or attach real personal data: not in tests, issues, screenshots or logs. The fixtures in `eval/` and the tests show the style to follow.
- **Privacy regressions block a merge.** A change must not let a real value reach a model, a provider, a log or another account.
- **Keep it general.** Detection works from patterns, checksums, headers and value shapes, not from lists of specific customers or files.

## Development

```bash
npm install
npm test            # unit and integration tests (must pass)
npx tsc --noEmit    # type check
npm run dev         # local server on http://localhost:8787
```

- New identifiers go in `src/identifiers.ts` (pattern, checksum validator, header aliases, format-preserving fake).
- Add a test for every bug fix and every new identifier or protocol path.
- Before a release, also run the evaluations (`scripts/run-eval.ts`, `scripts/run-robustness.ts`, `scripts/eval-column-classifier.ts`).

## Licence and sign-off

Swaparang is licensed under the GNU AGPL-3.0. By contributing, you agree that your contribution is licensed under the same terms.

Sign off each commit to certify the [Developer Certificate of Origin](https://developercertificate.org/), that you wrote the change or have the right to submit it:

```bash
git commit -s -m "Describe the change"
```

New source files start with `// SPDX-License-Identifier: AGPL-3.0-only`.

## Reporting security issues

Privately, as described in [SECURITY.md](SECURITY.md). Not in public issues.
