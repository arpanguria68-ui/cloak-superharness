# Changelog

## Unreleased

- Fixed: a name at the end of a line could be left readable when the next line began with a word such as "Account" or "City", and could swallow a label such as "Phone". Names listed one per line are now each hidden.
- The product is now called **Swaparang** (it was Cloak, then Cloaky), in the code as well as on screen: `SWAPARANG_*` settings, `swp_` keys, `swaparang-*` commands, `swaparang_file` and `swaparang_status` tools, `x-swaparang-*` headers and `~/.swaparang` folders.
- Nothing has to be reconfigured: `CLOAK_*` settings, `ck_` keys, `cloak-*` commands, the old tool names (also in allow and deny rules), `x-cloak-*` headers, `~/.cloak` folders and `cloak-rules.md` files keep working. People have to sign in again once, because the sign-in cookies are renamed.
- `SWAPARANG_OLD_DOMAIN`: after a move to a new address, apps connected to the previous one keep working and its pages redirect.
- Front page: rearranged on one shared grid, with the problem first and the proof beside each claim. It now covers the problem it solves, the full feature list, more test results, the decision model and its benchmark, and the research behind it. A new section offers a setup fine-tuned to your documents. Two graphs show how long a check takes and how each model trades catching more for hiding too much. `eval/README.md` says where each figure comes from.

## 0.2.0: first public release

**Connect any harness**
- Remote MCP over Streamable HTTP with OAuth 2.1: discovery, dynamic client registration, sign-in and consent, PKCE, refresh rotation and revocation. Cloak works as a custom connector in Claude.ai, Claude Desktop and ChatGPT; access tokens are metered Cloak keys.
- Anthropic Messages API (`/v1/messages`), passed through natively to Anthropic and translated for other backends. Streaming, tools and token counting are included; thinking blocks are passed through untouched.
- OpenAI-compatible gateway (`/v1/chat/completions`), with cloaked spreadsheet attachments.
- Local MCP over stdio, with proxy mode for wrapping other MCP servers.
- A "Connect a harness" picker for 17 harnesses, plus [CONNECTORS.md](CONNECTORS.md) and an MCP registry template.

**Privacy**
- About 60 identifier types for 15 regimes (HIPAA's 18 categories, GDPR / UK GDPR, CCPA, PCI DSS, DPDP, LGPD, PIPEDA, APPI, PIPL, PIPA, PDPA, POPIA, Australia, UAE), each with a checksum validator and a format-preserving fake.
- Compliance profiles: HIPAA dates cut to the year, PCI card numbers suppressed, GDPR online identifiers.
- Column decisions: `inspect_file`, `ask_column_rules` (an MCP elicitation form), `set_column_rules`, remembered per schema. "Keep" is refused for identifying columns.
- An optional local-model second opinion for unsure columns (tighten-only, with safeguards against vault poisoning).
- Guardrails: prompt injection (rules and optional local model), secrets, exfiltration links, invisible text.

**Operations**
- Per-key monthly quotas, rate limits, usage metering and a value-free audit log.
- Per-account vaults, workspaces and erasure on user deletion; an admin vault reset.
- Oracle Cloud Free Tier bundle (Caddy HTTPS, Cloak, Ollama small models), `setup.sh` and `scripts/post-deploy-check.mjs`.
- Hardening: non-root container, `Secure` cookies behind the proxy, per-client throttles, MCP session caps, log rotation, graceful shutdown, 0 known dependency vulnerabilities.

**Licence**
- Cloak is now free software under the GNU AGPL-3.0.
