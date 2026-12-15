# Security policy

Swaparang handles personal data and the keys that reveal it, so security reports are welcome and taken seriously.

## Reporting a vulnerability

Please **do not open a public issue**. Report it privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability**. Include:

- what an attacker can do, and the conditions they need (network access, a key, an account);
- steps to reproduce, ideally against a local instance with made-up data;
- the version or commit you tested.

You will get an acknowledgement within 5 working days. Fixes are released as soon as they are ready, and reporters are credited unless they prefer not to be.

**Never send real personal data in a report.** Use synthetic values like the ones in `eval/`.

## Scope

In scope:
- personal data reaching a model or upstream provider uncloaked;
- vault contents or real values exposed to a model, another account or an unauthenticated client;
- authentication, OAuth, key and session flaws;
- quota or rate-limit bypass;
- path traversal or file access outside a workspace;
- injection through tool results or files that defeats the guardrails.

Out of scope:
- detection misses on unusual data formats. These are bugs: open a normal issue with synthetic examples.
- denial of service through very large legitimate workloads.
- findings that need a compromised host or administrator account.

## Deployment hardening

See "Production readiness" in [README.md](README.md). In short:
- run behind HTTPS;
- keep `.env` and `data/` private and backed up;
- pin image versions;
- run `scripts/post-deploy-check.mjs` after every update.
