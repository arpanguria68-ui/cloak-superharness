# Swaparang Lite

One local binary (about 5 MB, no runtime) that swaps personal data for consistent stand-ins before
anything reaches an AI service, and puts the real values back in the reply. Use it on its own, or in
front of a Swaparang server so that what the rules catch never leaves your machine, even to Swaparang.

```
your app ──► swaparang-lite (this PC) ──► provider             (rules only)
your app ──► swaparang-lite (this PC) ──► Swaparang server ──► provider   (rules here, models there)
```

## What it catches

The Swaparang server's pattern rules: emails, phone numbers, card numbers (Luhn-checked), IBAN
(checksum), PAN, GSTIN, IFSC, Aadhaar, UPI IDs, vehicle numbers, IP addresses, URLs, passport
numbers and PIN codes. Credentials (private keys, JWTs, cloud and Git tokens, connection-string
passwords, `password=...`) are removed and never put back.

Names are not found by rules. List the ones that matter (people, clients, projects) with `--terms
FILE` (one per line) or `SWAPARANG_LITE_TERMS="Asha Verma,Project Falcon"`, or run behind a Swaparang
server, whose models find the rest.

Stand-ins keep their shape: a card stays a valid card number, a Gmail address stays on gmail.com, a
phone stays a phone. The same value always gets the same stand-in (keyed HMAC-SHA256). Set
`SWAPARANG_LITE_SECRET` to keep stand-ins stable across restarts.

## Use

```
# local endpoint for any OpenAI or Anthropic client: base URL http://127.0.0.1:8790/v1
swaparang-lite serve                                   # → https://api.openai.com/v1, your app's key is passed on
swaparang-lite serve --upstream https://api.anthropic.com/v1
swaparang-lite serve --server https://swaparang.example.com      # through your Swaparang server; use your Swaparang key
swaparang-lite serve --key-env OPENAI_API_KEY          # key from an env variable instead of the app's

# files
swaparang-lite cloak notes.txt --map notes.map.json > notes.cloaked.txt
swaparang-lite reveal answer.txt --map notes.map.json
swaparang-lite scan notes.txt                          # what the rules find, without changing anything

# MCP (Claude Desktop, Cursor...): tools read and write files here, the model sees only stand-ins
swaparang-lite mcp --root C:\Users\me\Documents\cases
```

Claude Desktop `claude_desktop_config.json`:

```json
{ "mcpServers": { "swaparang-lite": { "command": "C:\\tools\\swaparang-lite.exe", "args": ["mcp", "--root", "C:\\cases"], "env": { "SWAPARANG_LITE_TERMS": "Asha Verma" } } } }
```

## Behaviour

- Cloaks the content of `messages`, `system`, `input`, `prompt` and `instructions`; ids, roles and
  image bytes are left alone.
- Restores replies, streamed ones too (OpenAI chat, OpenAI Responses, Anthropic), holding back a few
  characters when a stand-in is split across chunks.
- Fails closed: a body it cannot read (not JSON, file uploads, audio) is refused with 400/415 and
  nothing is sent.
- Listens on 127.0.0.1 only unless you pass `--host`. `GET /health` shows counts.
- The map file from `cloak --map` holds the real values: keep it private.

## Build

```
cargo build --release          # target/release/swaparang-lite(.exe)
cargo test
```

On Windows with the GNU Rust toolchain, MinGW binutils and gcc must be on PATH (for example
WinLibs: `winget install BrechtSanders.WinLibs.POSIX.MSVCRT`). The MSVC toolchain needs nothing extra.
