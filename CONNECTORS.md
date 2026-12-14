# Connecting Cloaky to any harness

Cloaky speaks the protocols agent harnesses already use. Point the harness at Cloaky instead of the model provider, and personal data is swapped for consistent fakes on the way out and restored on the way back. Every call is metered on a Cloaky key.

Replace `https://cloak.example.com` with your server, and `ck_...` with a key from the Gateway card. On the Gateway card, **Connect a harness** generates each snippet with your address and key filled in.

| Protocol | Endpoint | Used by |
|---|---|---|
| MCP, Streamable HTTP + OAuth 2.1 | `https://cloak.example.com/mcp` | Claude.ai and Claude Desktop custom connectors, ChatGPT connectors |
| MCP, Streamable HTTP + bearer key | `https://cloak.example.com/mcp` | Claude Code, Cursor, VS Code, Windsurf, OpenAI Agents SDK, LangChain, n8n |
| MCP over stdio (local) | `node dist/mcp-cli.js --root <folder>` | Local agents with files on the same machine |
| Anthropic Messages API | `https://cloak.example.com` (`/v1/messages`) | Claude Code (`ANTHROPIC_BASE_URL`), Anthropic SDKs, harnesses built on Claude |
| OpenAI Chat Completions | `https://cloak.example.com/v1` | OpenAI SDKs, Codex CLI (chat wire), LangChain, LlamaIndex, Dify, Flowise, Open WebUI, n8n |

## What each path protects

- **MCP tools** (`cloak_file`, `inspect_file`, `list_files`, `reveal_to_file`, `set_column_rules`, `ask_column_rules`, `compliance_report`, `cloak_status`). The model only sees cloaked file contents; `reveal_to_file` writes real values to the workspace, where you download them.
- **Model gateway** (Messages API and Chat Completions). Prompts, system prompts, earlier turns, tool results, tool inputs and attached spreadsheets are cloaked before they reach the provider. Replies and tool inputs are decoded, streamed ones included, so tools run with real values. Claude's signed thinking blocks pass through untouched.
- **Both.** Guardrails run first (prompt injection, secrets, exfiltration links). Compliance profiles apply, and the key's quota and rate limit are enforced.

## Claude.ai / Claude Desktop

Settings > Connectors > **Add custom connector**. Paste `https://cloak.example.com/mcp`, then sign in to Cloaky and click **Allow**. The connector gets its own metered key, named `OAuth: Claude`, which you can revoke on the Gateway card.

## ChatGPT

In connector settings (developer mode), create a connector with URL `https://cloak.example.com/mcp` and OAuth authentication, then sign in to Cloaky and click Allow.

## Claude Code

Cloaky's tools:

```bash
claude mcp add --transport http cloak https://cloak.example.com/mcp --header "Authorization: Bearer ck_..."
```

Leave out `--header` to sign in with OAuth instead (`/mcp` inside Claude Code).

To route all of Claude Code's model traffic through Cloaky, so files, prompts and tool results are cloaked before they reach the model:

```bash
export ANTHROPIC_BASE_URL="https://cloak.example.com"
export ANTHROPIC_AUTH_TOKEN="ck_..."
claude
```

Create the key on an **Anthropic** connection (your Anthropic API key) to keep using Claude models. Keys on other connections are translated to that backend's API.

## Cursor, VS Code, Windsurf

```json
// Cursor: ~/.cursor/mcp.json
{ "mcpServers": { "cloak": { "url": "https://cloak.example.com/mcp", "headers": { "Authorization": "Bearer ck_..." } } } }

// VS Code: .vscode/mcp.json
{ "servers": { "cloak": { "type": "http", "url": "https://cloak.example.com/mcp", "headers": { "Authorization": "Bearer ck_..." } } } }

// Windsurf: ~/.codeium/windsurf/mcp_config.json
{ "mcpServers": { "cloak": { "serverUrl": "https://cloak.example.com/mcp", "headers": { "Authorization": "Bearer ck_..." } } } }
```

## Clients that only start local (stdio) servers

```json
{ "mcpServers": { "cloak": { "command": "npx", "args": ["-y", "mcp-remote", "https://cloak.example.com/mcp", "--header", "Authorization:${CLOAK_AUTH}"], "env": { "CLOAK_AUTH": "Bearer ck_..." } } } }
```

`mcp-remote` is a third-party bridge. Alternatively, run Cloaky itself locally over stdio: `node dist/mcp-cli.js --root <folder>` (see README, "MCP server").

## Codex CLI

```toml
# ~/.codex/config.toml   (and: export CLOAK_API_KEY="ck_...")
model_provider = "cloak"
model = "default"

[model_providers.cloak]
name = "Cloaky"
base_url = "https://cloak.example.com/v1"
env_key = "CLOAK_API_KEY"
wire_api = "chat"
```

## SDKs and frameworks

```python
from openai import OpenAI                      # OpenAI SDK
client = OpenAI(base_url="https://cloak.example.com/v1", api_key="ck_...")

import anthropic                               # Anthropic SDK
client = anthropic.Anthropic(base_url="https://cloak.example.com", api_key="ck_...")

from agents.mcp import MCPServerStreamableHttp # OpenAI Agents SDK: Cloaky's tools
cloak = MCPServerStreamableHttp(name="cloak", params={"url": "https://cloak.example.com/mcp", "headers": {"Authorization": "Bearer ck_..."}})

from langchain_openai import ChatOpenAI        # LangChain
llm = ChatOpenAI(base_url="https://cloak.example.com/v1", api_key="ck_...", model="default")

from llama_index.llms.openai_like import OpenAILike   # LlamaIndex
llm = OpenAILike(api_base="https://cloak.example.com/v1", api_key="ck_...", model="default", is_chat_model=True)
```

**n8n, Dify, Flowise:**
- For the model, use an OpenAI-compatible credential with base URL `https://cloak.example.com/v1` and the key.
- For tools (n8n's MCP Client node), use `https://cloak.example.com/mcp` with Bearer authentication.

## Files for `cloak_file`

```bash
curl https://cloak.example.com/v1/workspace/files -H "Authorization: Bearer ck_..." -F file=@customers.xlsx   # upload
curl https://cloak.example.com/v1/workspace/files -H "Authorization: Bearer ck_..."                          # list
curl -O https://cloak.example.com/v1/workspace/files/letter.txt -H "Authorization: Bearer ck_..."            # download a reveal_to_file result
```

## Listing in the MCP registry

[deploy/registry/server.json](deploy/registry/server.json) is a template entry for the official MCP registry. Set your domain and namespace, then publish it with the registry's `mcp-publisher` tool.

## Checking a connection

`CLOAK_CHECK_KEY=ck_... node scripts/post-deploy-check.mjs https://cloak.example.com` checks HTTPS, both APIs, MCP, the workspace and metering with made-up data.
