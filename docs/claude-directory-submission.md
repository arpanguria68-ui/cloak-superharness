# Claude connectors directory: submission checklist

Where Swaparang's remote MCP server stands against Anthropic's directory requirements (checked
2026-12-11 against the live server; policy page dated 2026-10-27). Sources:
[submission](https://claude.com/docs/connectors/building/submission),
[review criteria](https://claude.com/docs/connectors/building/review-criteria),
[authentication](https://claude.com/docs/connectors/building/authentication.md),
[verification](https://claude.com/docs/connectors/verification.md),
[directory policy](https://support.claude.com/en/articles/13145358-anthropic-software-directory-policy).

There is no separate certification. Every submission is scanned and listed as **Community**;
listings Anthropic flags as highly useful are escalated automatically to **Verified** review (a
functional test of each tool). Verified is a quality and compatibility check, not a security audit.

Legend: ✅ done · ⚠️ partly / needs a decision · ❌ to do · 👤 only you can do it

## 1. Server and authentication

| Requirement | Status | Notes |
|---|---|---|
| Remote server over HTTPS with a certificate from a recognised CA (Policy 5.D) | ✅ | Let's Encrypt |
| Streamable HTTP transport (Policy 5.F) | ✅ | `POST /mcp` |
| Unauthenticated request → `401` with `WWW-Authenticate: Bearer resource_metadata="…"` | ✅ | |
| Protected resource metadata `resource` equals the MCP URL exactly | ✅ | `https://<domain>/mcp` |
| Authorization server metadata (RFC 8414) reachable | ✅ | `/.well-known/oauth-authorization-server` |
| PKCE S256 advertised and enforced | ✅ | |
| Dynamic Client Registration (`oauth_dcr`) | ✅ | `/oauth/register` |
| Redirect `https://claude.ai/api/mcp/auth_callback` accepted | ✅ | |
| Loopback redirects on **any port** (Claude Code, RFC 8252) | ✅ | fixed 2026-12-11 (`redirectMatches`) |
| Token endpoint takes `application/x-www-form-urlencoded`; dead refresh → `invalid_grant` | ✅ | |
| Refresh tokens rotate | ✅ | |
| OAuth endpoints answer in under 10 s (refresh under 30 s) | ✅ | ~0.2 s |
| `scope` in the 401 header | ⚠️ | optional; Claude falls back to `scopes_supported: ["mcp"]` |
| Client ID Metadata Document (`oauth_cimd`) | ⚠️ | optional; DCR is enough. Add later for heavy traffic. |
| No tokens in query strings | ✅ | header only |
| Server domain matches your service; you control every endpoint (Policy 3.F) | ❌ 👤 | move from `sslip.io` to your own domain first; the URL is hard to change after publishing |

## 2. Tools

| Requirement | Status | Notes |
|---|---|---|
| Every tool has a `title` | ✅ | 8 tools |
| `readOnlyHint` on read tools, `destructiveHint` on write tools | ✅ | `reveal_to_file` now `destructiveHint: true` (it can overwrite); test 81 guards this |
| Names ≤ 64 characters | ✅ | |
| Read and write split; no catch-all request tool | ✅ | |
| Descriptions match behaviour; no instructions to call other software | ✅ | review once more before submitting |
| Helpful errors, never a bare "Bad Request" | ✅ | tool errors explain what to fix |
| Output proportionate (token frugality, Policy 5.B) | ⚠️ | `swaparang_file` returns whole files up to the size limit; consider a `max_rows` / summary option |
| Collects only what it needs; no reading Claude's memory or chats (Policy 1.E, 1.G) | ✅ | see privacy policy: call records hold stand-ins only, in memory |

## 3. Listing, documents, support

| Requirement | Status | Notes |
|---|---|---|
| Privacy policy URL covering collection, use, storage, sharing, retention, contact (Policy 3.A; missing = immediate rejection) | ⚠️ 👤 | `/privacy` written; set `SWAPARANG_LEGAL_OPERATOR` + `SWAPARANG_LEGAL_CONTACT` and have it reviewed so the Draft notice goes |
| Public documentation URL: setup, how it works, troubleshooting (Policy 3.C) | ❌ | needs a public page; the README is too long for users. Can be a help page on your domain |
| Verified support contact (Policy 3.B) | ❌ 👤 | a support email on your domain |
| Test account with sample data for reviewers (Policy 3.D) | ❌ 👤 | create a `reviewer` user with a funded model connection and sample files; send credentials only when a reviewer emails, never in the portal |
| At least 3 working example prompts (Policy 3.E) | ✅ | drafted below |
| Icon | ❌ 👤 | no size is published; prepare a square PNG (512×512 is a safe choice) |
| Company name, website, primary contact | ❌ 👤 | |
| Anthropic Software Directory Terms accepted | ❌ 👤 | in the portal, as a Team/Enterprise Owner or on a paid plan |

## 4. Policy fit

| Area | Status | Notes |
|---|---|---|
| High-risk domains (finance, healthcare, legal) need human-in-the-loop and disclosure (Policy 1.B) | ⚠️ | Swaparang is used with financial and health data. State clearly that it hides data and does not make decisions, and keep the "no detector is perfect" notice in the docs |
| No money movement, ads, media generation, adult content (Policy 4) | ✅ | |
| Notify Anthropic of material changes after listing (Policy 3.H) | 👤 | changes to tools, data practices or endpoints may trigger re-review |

## 5. Before you press Submit

1. Own domain live, certificate issued, `SWAPARANG_DOMAIN` updated, MCP URL is `https://<domain>/mcp`.
2. Legal details set; `/privacy` shows no Draft notice.
3. Public docs page and support email live.
4. Reviewer account ready with a model connection that has credit and a capped allowance.
5. Run every tool yourself:
   `npx @modelcontextprotocol/inspector --cli https://<domain>/mcp --transport http --method tools/list`
   then add the server as a custom connector in Claude and call each tool once.
6. Portal: https://claude.ai/directory/manage → Submit new → MCP connector.
7. Escalations: mcp-review@anthropic.com.

## Draft listing text

**Name (≤100):** Swaparang: privacy layer for AI

**One-liner (≤200):** Hides names, contact details, account and ID numbers in your files before Claude
reads them, and puts the real values back in what you save.

**Description (≤2,000):**
Swaparang lets Claude work with spreadsheets and documents that contain personal data without seeing it.
When Claude reads a file through Swaparang, every personal value (names, emails, phone numbers, card,
bank and government ID numbers) is swapped for a consistent stand-in, and credentials are removed.
Claude analyses, summarises and drafts with the stand-ins; when you need the real document, Swaparang
writes it to your shared folder with the real values restored, without showing them to Claude.
The same person always gets the same stand-in, so totals, joins across sheets and follow-up questions
still work. You choose how each column is treated (hide, keep, generalise, remove), and a compliance
report shows what was found and how it was handled. Swaparang finds most personal data, but no detector
is perfect; review results before sharing regulated data.

**Categories (pick the closest the portal offers):** Security · Data & analytics · Productivity

**Use cases:** analyse customer or employee spreadsheets; draft letters or reports from records and
save them with real details; check a file for personal data before sharing it.

**What users need first:** a Swaparang account (Google, GitHub or password sign-in) and files in the
shared folder. **Reads and writes:** both (`reveal_to_file` writes to the shared folder only).

**Example prompts (Policy 3.E):**
1. "Using Swaparang, read customers.xlsx and tell me which five customers spent the most last quarter."
2. "Check orders.csv with Swaparang's compliance report: what personal data is in it and how is each
   column handled?"
3. "Read complaints.xlsx through Swaparang, draft a reply to the three oldest open complaints, and save
   the drafts with the real names to replies.md."
