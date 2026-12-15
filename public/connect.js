// SPDX-License-Identifier: AGPL-3.0-only
// "Connect a harness": ready-to-paste setup for agent harnesses, IDEs, SDKs and automation tools.
// Reads the endpoint from the Gateway card; uses the key just created when it is still on screen.
(() => {
  const HARNESSES = [
    ["claude-connector", "Claude.ai / Claude Desktop (custom connector)"],
    ["chatgpt", "ChatGPT (connector)"],
    ["claude-code-mcp", "Claude Code: Swaparang tools (MCP)"],
    ["claude-code-gateway", "Claude Code: route all model traffic through Swaparang"],
    ["cursor", "Cursor"],
    ["vscode", "VS Code (Copilot agent mode)"],
    ["windsurf", "Windsurf"],
    ["stdio", "Any stdio-only MCP client (Claude Desktop config, Zed, ...)"],
    ["codex", "Codex CLI"],
    ["openai-py", "OpenAI SDK (Python)"],
    ["openai-js", "OpenAI SDK (JavaScript)"],
    ["anthropic-py", "Anthropic SDK (Python)"],
    ["agents-sdk", "OpenAI Agents SDK (MCP tools)"],
    ["langchain", "LangChain / LangGraph"],
    ["llamaindex", "LlamaIndex"],
    ["n8n", "n8n / Dify / Flowise"],
    ["curl", "curl / any HTTP client"]
  ];

  const origin = () => (document.getElementById("gwBaseUrl")?.textContent || "").trim().replace(/\/v1\/?$/, "");
  const key = () => {
    const box = document.getElementById("gwSecretBox");
    const s = (document.getElementById("gwSecret")?.textContent || "").trim();
    return box && !box.hidden && /^(swp|ck)_/.test(s) ? s : "<your Swaparang key>";
  };

  const build = (id, O, K) => {
    const mcp = `${O}/mcp`;
    switch (id) {
      case "claude-connector":
        return ["In Claude: Settings > Connectors > Add custom connector. Paste the URL, then sign in to Swaparang and click Allow. No key needed: signing in creates a metered key for that connector.", mcp];
      case "chatgpt":
        return ["In ChatGPT's connector settings (developer mode), create a connector with this URL and OAuth authentication, then sign in to Swaparang and click Allow.", mcp];
      case "claude-code-mcp":
        return ["Adds Swaparang's tools (swaparang_file, inspect_file, reveal_to_file, ...) to Claude Code. Leave out --header to sign in with OAuth instead (run /mcp in Claude Code).",
          `claude mcp add --transport http swaparang ${mcp} --header "Authorization: Bearer ${K}"`];
      case "claude-code-gateway":
        return ["Every prompt, file and tool result Claude Code sends is cloaked; replies and tool inputs come back decoded. Create the key on an Anthropic connection to keep using Claude models (other connections are translated).",
          `# bash / zsh\nexport ANTHROPIC_BASE_URL="${O}"\nexport ANTHROPIC_AUTH_TOKEN="${K}"\nclaude\n\n# PowerShell\n$env:ANTHROPIC_BASE_URL = "${O}"\n$env:ANTHROPIC_AUTH_TOKEN = "${K}"\nclaude`];
      case "cursor":
        return ["Save as ~/.cursor/mcp.json (all projects) or .cursor/mcp.json (one project).",
          JSON.stringify({ mcpServers: { swaparang: { url: mcp, headers: { Authorization: `Bearer ${K}` } } } }, null, 2)];
      case "vscode":
        return ["Save as .vscode/mcp.json in the workspace, then start the server from the MCP view.",
          JSON.stringify({ servers: { swaparang: { type: "http", url: mcp, headers: { Authorization: `Bearer ${K}` } } } }, null, 2)];
      case "windsurf":
        return ["Save as ~/.codeium/windsurf/mcp_config.json.",
          JSON.stringify({ mcpServers: { swaparang: { serverUrl: mcp, headers: { Authorization: `Bearer ${K}` } } } }, null, 2)];
      case "stdio":
        return ["For clients that only start local (stdio) servers: the mcp-remote bridge (a third-party npm package) connects them to Swaparang's URL.",
          JSON.stringify({ mcpServers: { swaparang: { command: "npx", args: ["-y", "mcp-remote", mcp, "--header", "Authorization:${SWAPARANG_AUTH}"], env: { SWAPARANG_AUTH: `Bearer ${K}` } } } }, null, 2)];
      case "codex":
        return ["Add to ~/.codex/config.toml and set SWAPARANG_API_KEY. Codex then sends its model traffic through Swaparang (chat wire format).",
          `model_provider = "swaparang"\nmodel = "default"\n\n[model_providers.swaparang]\nname = "Swaparang"\nbase_url = "${O}/v1"\nenv_key = "SWAPARANG_API_KEY"\nwire_api = "chat"\n\n# then: export SWAPARANG_API_KEY="${K}"`];
      case "openai-py":
        return ["pip install openai", `from openai import OpenAI\n\nclient = OpenAI(base_url="${O}/v1", api_key="${K}")\nr = client.chat.completions.create(model="default", messages=[{"role": "user", "content": "Hello"}])\nprint(r.choices[0].message.content)`];
      case "openai-js":
        return ["npm install openai", `import OpenAI from "openai";\n\nconst client = new OpenAI({ baseURL: "${O}/v1", apiKey: "${K}" });\nconst r = await client.chat.completions.create({ model: "default", messages: [{ role: "user", content: "Hello" }] });\nconsole.log(r.choices[0].message.content);`];
      case "anthropic-py":
        return ["pip install anthropic", `import anthropic\n\nclient = anthropic.Anthropic(base_url="${O}", api_key="${K}")\nm = client.messages.create(model="default", max_tokens=300, messages=[{"role": "user", "content": "Hello"}])\nprint(m.content[0].text)`];
      case "agents-sdk":
        return ["pip install openai-agents. Swaparang's tools in an agent; the model can go through Swaparang too.",
          `from agents import Agent, Runner\nfrom agents.mcp import MCPServerStreamableHttp\n\nasync with MCPServerStreamableHttp(name="swaparang", params={"url": "${mcp}", "headers": {"Authorization": "Bearer ${K}"}}) as cloak:\n    agent = Agent(name="analyst", instructions="Use Swaparang to read files.", mcp_servers=[swaparang])\n    result = await Runner.run(agent, "Summarise customers.xlsx")\n    print(result.final_output)`];
      case "langchain":
        return ["pip install langchain-openai langchain-mcp-adapters",
          `from langchain_openai import ChatOpenAI\nfrom langchain_mcp_adapters.client import MultiServerMCPClient\n\nllm = ChatOpenAI(base_url="${O}/v1", api_key="${K}", model="default")\nclient = MultiServerMCPClient({"cloak": {"transport": "streamable_http", "url": "${mcp}", "headers": {"Authorization": "Bearer ${K}"}}})\ntools = await client.get_tools()`];
      case "llamaindex":
        return ["pip install llama-index-llms-openai-like", `from llama_index.llms.openai_like import OpenAILike\n\nllm = OpenAILike(api_base="${O}/v1", api_key="${K}", model="default", is_chat_model=True)\nprint(llm.complete("Hello"))`];
      case "n8n":
        return ["Model: an OpenAI credential with Base URL set to the first line and the key as API key. Tools: an MCP Client node with the second line as its HTTP Streamable endpoint and Bearer authentication with the key. Dify and Flowise: add an OpenAI-compatible model provider with the same base URL and key.",
          `${O}/v1\n${mcp}`];
      case "curl":
        return ["Chat, upload a file for swaparang_file, check usage.",
          `curl ${O}/v1/chat/completions -H "Authorization: Bearer ${K}" -H "Content-Type: application/json" \\\n  -d '{"model":"default","messages":[{"role":"user","content":"Hello"}]}'\n\ncurl ${O}/v1/workspace/files -H "Authorization: Bearer ${K}" -F file=@customers.xlsx\n\ncurl ${O}/v1/usage -H "Authorization: Bearer ${K}"`];
      default:
        return ["", ""];
    }
  };

  const select = document.getElementById("gwHarness");
  if (!select) return;
  select.innerHTML = HARNESSES.map(([id, label]) => `<option value="${id}">${label}</option>`).join("");
  const render = () => {
    const [note, snippet] = build(select.value, origin() || location.origin, key());
    document.getElementById("gwHarnessNote").textContent = note;
    document.getElementById("gwHarnessSnippet").textContent = snippet;
  };
  select.addEventListener("change", render);
  // re-render when the endpoint loads or a new key appears
  for (const id of ["gwBaseUrl", "gwSecret"]) {
    const el = document.getElementById(id);
    if (el) new MutationObserver(render).observe(el, { childList: true, characterData: true, subtree: true });
  }
  const box = document.getElementById("gwSecretBox");
  if (box) new MutationObserver(render).observe(box, { attributes: true, attributeFilter: ["hidden"] });
  render();
})();
