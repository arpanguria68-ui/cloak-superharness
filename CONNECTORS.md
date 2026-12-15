# Connecting Swaparang to any harness

Swaparang speaks the protocols agent harnesses already use. Point the harness at Swaparang instead of the model provider, and personal data is swapped for consistent fakes on the way out and restored on the way back. Every call is metered on a Swaparang key.

Replace `https://swaparang.example.com` with your server, and `swp_...` with a key from the Gateway card. On the Gateway card, **Connect a harness** generates each snippet with your address and key filled in.

| Protocol | Endpoint | Used by |
|---|---|---|
| MCP, Streamable HTTP + OAuth 2.1 | `https://swaparang.example.com/mcp` | Claude.ai and Claude Desktop custom connectors, ChatGPT connectors |
| MCP, Streamable HTTP + bearer key | `https://swaparang.example.com/mcp` | Claude Code, Cursor, VS Code, Windsurf, OpenAI Agents SDK, LangChain, n8n |
| MCP over stdio (local) | `node dist/mcp-cli.js --root <folder>` | Local agents with files on the same machine |
| Anthropic Messages API | `https://swaparang.example.com` (`/v1/messages`) | Claude Code (`ANTHROPIC_BASE_URL`), Anthropic SDKs, harnesses built on Claude |
| OpenAI Chat Completions | `https://swaparang.example.com/v1` | OpenAI SDKs, Codex CLI (chat wire), LangChain, LlamaIndex, Dify, Flowise, Open WebUI, n8n |

## What each path protects

- **MCP tools** (`swaparang_file`, `inspect_file`, `list_files`, `reveal_to_file`, `set_column_rules`, `ask_column_rules`, `compliance_report`, `swaparang_status`). The model only sees cloaked file contents; `reveal_to_file` writes real values to the workspace, where you download them.
- **Model gateway** (Messages API and Chat Completions). Prompts, system prompts, earlier turns, tool results, tool inputs and attached spreadsheets are cloaked before they reach the provider. Replies and tool inputs are decoded, streamed ones included, so tools run with real values. Claude's signed thinking blocks pass through untouched.
- **Both.** Guardrails run first (prompt injection, secrets, exfiltration links). Compliance profiles apply, and the key's quota and rate limit are enforced.

## Claude.ai / Claude Desktop

Settings > Connectors > **Add custom connector**. Paste `https://swaparang.example.com/mcp`, then sign in to Swaparang and click **Allow**. The connector gets its own metered key, named `OAuth: Claude`, which you can revoke on the Gateway card.

## ChatGPT

In connector settings (developer mode), create a connector with URL `https://swaparang.example.com/mcp` and OAuth authentication, then sign in to Swaparang and click Allow.

## Claude Code

Swaparang's tools:

```bash
claude mcp add --transport http swaparang https://swaparang.example.com/mcp --header "Authorization: Bearer swp_..."
```

Leave out `--header` to sign in with OAuth instead (`/mcp` inside Claude Code).

To route all of Claude Code's model traffic through Swaparang, so files, prompts and tool results are cloaked before they reach the model:

```bash
export ANTHROPIC_BASE_URL="https://swaparang.example.com"
export ANTHROPIC_AUTH_TOKEN="swp_..."
claude
```

Create the key on an **Anthropic** connection (your Anthropic API key) to keep using Claude models. Keys on other connections are translated to that backend's API.

## Cursor, VS Code, Windsurf

```json
// Cursor: ~/.cursor/mcp.json
{ "mcpServers": { "swaparang": { "url": "https://swaparang.example.com/mcp", "headers": { "Authorization": "Bearer swp_..." } } } }

// VS Code: .vscode/mcp.json
{ "servers": { "swaparang": { "type": "http", "url": "https://swaparang.example.com/mcp", "headers": { "Authorization": "Bearer swp_..." } } } }

// Windsurf: ~/.codeium/windsurf/mcp_config.json
{ "mcpServers": { "swaparang": { "serverUrl": "https://swaparang.example.com/mcp", "headers": { "Authorization": "Bearer swp_..." } } } }
```

## Clients that only start local (stdio) servers

```json
{ "mcpServers": { "swaparang": { "command": "npx", "args": ["-y", "mcp-remote", "https://swaparang.example.com/mcp", "--header", "Authorization:${SWAPARANG_AUTH}"], "env": { "SWAPARANG_AUTH": "Bearer swp_..." } } } }
```

`mcp-remote` is a third-party bridge. Alternatively, run Swaparang itself locally over stdio: `node dist/mcp-cli.js --root <folder>` (see README, "MCP server").

## Codex CLI

```toml
# ~/.codex/config.toml   (and: export SWAPARANG_API_KEY="swp_...")
model_provider = "swaparang"
model = "default"

[model_providers.swaparang]
name = "Swaparang"
base_url = "https://swaparang.example.com/v1"
env_key = "SWAPARANG_API_KEY"
wire_api = "chat"
```

## SDKs and frameworks

```python
from openai import OpenAI                      # OpenAI SDK
client = OpenAI(base_url="https://swaparang.example.com/v1", api_key="swp_...")

import anthropic                               # Anthropic SDK
client = anthropic.Anthropic(base_url="https://swaparang.example.com", api_key="swp_...")

from agents.mcp import MCPServerStreamableHttp # OpenAI Agents SDK: Swaparang's tools
swaparang = MCPServerStreamableHttp(name="swaparang", params={"url": "https://swaparang.example.com/mcp", "headers": {"Authorization": "Bearer swp_..."}})

from langchain_openai import ChatOpenAI        # LangChain
llm = ChatOpenAI(base_url="https://swaparang.example.com/v1", api_key="swp_...", model="default")

from llama_index.llms.openai_like import OpenAILike   # LlamaIndex
llm = OpenAILike(api_base="https://swaparang.example.com/v1", api_key="swp_...", model="default", is_chat_model=True)
```

**n8n, Dify, Flowise:**
- For the model, use an OpenAI-compatible credential with base URL `https://swaparang.example.com/v1` and the key.
- For tools (n8n's MCP Client node), use `https://swaparang.example.com/mcp` with Bearer authentication.

## Files for `swaparang_file`

```bash
curl https://swaparang.example.com/v1/workspace/files -H "Authorization: Bearer swp_..." -F file=@customers.xlsx   # upload
curl https://swaparang.example.com/v1/workspace/files -H "Authorization: Bearer swp_..."                          # list
curl -O https://swaparang.example.com/v1/workspace/files/letter.txt -H "Authorization: Bearer swp_..."            # download a reveal_to_file result
```

## Listing in the MCP registry

[deploy/registry/server.json](deploy/registry/server.json) is a template entry for the official MCP registry. Set your domain and namespace, then publish it with the registry's `mcp-publisher` tool.

## Checking a connection

`SWAPARANG_CHECK_KEY=swp_... node scripts/post-deploy-check.mjs https://swaparang.example.com` checks HTTPS, both APIs, MCP, the workspace and metering with made-up data.
