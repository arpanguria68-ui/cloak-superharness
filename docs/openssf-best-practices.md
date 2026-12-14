# OpenSSF Best Practices badge: answers

The [OpenSSF Best Practices badge](https://www.bestpractices.dev) is free. A maintainer signs in with GitHub, adds the project and answers the "passing" questions below. When it is granted, add the badge it gives to the top of `README.md`; the OpenSSF Scorecard then also scores "CII-Best-Practices".

Project URL: `https://github.com/arpanguria68-ui/cloak-superharness`

## Basics

| Criterion | Answer | Where |
|---|---|---|
| Describe what the software does | Met | `README.md` opening section |
| How to get, give feedback and contribute | Met | `README.md`, `CONTRIBUTING.md`, GitHub issues |
| Contribution requirements | Met | `CONTRIBUTING.md` (synthetic data only, tests must pass) |
| FLOSS licence | Met: AGPL-3.0 | `LICENSE` |
| Licence in a standard location | Met | `LICENSE` in the repository root |
| Basic documentation | Met | `README.md`, `docs/` |
| External interface documented | Met | `README.md` API, MCP and gateway sections |
| Project site uses HTTPS | Met | GitHub and https://cloak.arpan-guria.in (Mozilla Observatory A+) |
| Discussion mechanism | Met | GitHub issues and pull requests |
| English | Met | |

## Change control

| Criterion | Answer | Where |
|---|---|---|
| Public version-controlled repository | Met | GitHub |
| Interim versions tracked | Met | Every change goes through a pull request into `main` |
| Unique version numbers | Met | `package.json` version, git tags and releases |
| Release notes | Met | `CHANGELOG.md` and GitHub releases |

## Reporting

| Criterion | Answer | Where |
|---|---|---|
| Bug-report process | Met | GitHub issues |
| Vulnerability-report process | Met | `SECURITY.md`; GitHub private vulnerability reporting is on |
| Private vulnerability reports | Met | Security tab → Report a vulnerability |
| Initial response within 14 days | Met | `SECURITY.md` promises an acknowledgement within 5 working days |

## Quality

| Criterion | Answer | Where |
|---|---|---|
| Working build system | Met | `npm ci && npm run build`; `cargo build` in `lite/` |
| Automated test suite | Met | `npm test` (node:test, 95 tests); `cargo test` in `lite/` |
| Tests run in CI | Met | `.github/workflows/ci.yml` on every push and pull request |
| New tests for new functionality | Met | `CONTRIBUTING.md`; each feature adds tests in `test/run-tests.ts` |
| Compiler warnings / linting | Met | TypeScript `strict: true`, `tsc --noEmit` in CI |

## Security

| Criterion | Answer | Where |
|---|---|---|
| Secure development knowledge | Met | Threat model and scope in `SECURITY.md` |
| Uses standard, public cryptography | Met | Node `crypto` (AES-256-GCM, scrypt, SHA-256, HMAC); no home-made crypto |
| Delivery protected against MITM | Met | GitHub over HTTPS; images pinned by digest; actions pinned by commit |
| No unpatched known vulnerabilities older than 60 days | Met | Dependabot alerts and weekly update PRs. Open: GHSA-2756-j7rr-9464 (unzipper, published 2026-12-07) via exceljs; it affects only unzipper's extract-to-disk, which Cloaky never calls, and unzipper 0.12 breaks exceljs's streaming reader (test 96). Move once exceljs ships a fix. |
| No leaked credentials | Met | GitHub secret scanning and push protection on |
| Static analysis | Met | CodeQL (`security-extended`) on every pull request and weekly |
| Dynamic analysis | Met | Integration tests drive the HTTP server, auth, guest isolation and SSRF guards end to end |
