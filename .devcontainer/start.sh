#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Starts Swaparang in a GitHub Codespace (or any dev container) with its data kept in ./data (git-ignored).
# The vault passphrase comes from the SWAPARANG_VAULT_PASSPHRASE Codespaces secret, or else a random one
# made once and stored next to the vault (readable only by you).
set -euo pipefail
cd "$(dirname "$0")/.."
# Settings under the old name (CLOAK_*) still work: copy each to SWAPARANG_* when that is blank
for old in $(compgen -v CLOAK_ || true); do
  new="SWAPARANG_${old#CLOAK_}"
  [ -n "${!new:-}" ] || export "$new=${!old}"
done
export SWAPARANG_VAULT_PATH="${SWAPARANG_VAULT_PATH:-$PWD/data/vault/vault.enc.json}"
mkdir -p "$(dirname "$SWAPARANG_VAULT_PATH")"
if [ -z "${SWAPARANG_VAULT_PASSPHRASE:-}" ]; then
  key="$(dirname "$SWAPARANG_VAULT_PATH")/.passphrase"
  if [ ! -s "$key" ]; then
    (umask 077 && head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$key")
  fi
  SWAPARANG_VAULT_PASSPHRASE="$(cat "$key")"
  export SWAPARANG_VAULT_PASSPHRASE
fi
[ -f dist/server.js ] || npm run build
# Local models set up by .devcontainer/models.sh: serve them and point Swaparang at them (secrets still win)
if [ -f data/models.env ]; then
  while IFS='=' read -r k v; do
    case "$k" in '' | \#*) continue ;; esac
    [ -n "${!k:-}" ] || export "$k=$v"
  done <data/models.env
  if command -v ollama >/dev/null 2>&1 && ! curl -sf http://127.0.0.1:11434/api/tags >/dev/null; then
    # keep models loaded between requests (Ollama unloads after 5 idle minutes, and loading again is slow)
    OLLAMA_KEEP_ALIVE="${OLLAMA_KEEP_ALIVE:-24h}" nohup ollama serve >/tmp/ollama.log 2>&1 &
    for _ in $(seq 1 30); do curl -sf http://127.0.0.1:11434/api/tags >/dev/null && break; sleep 1; done
  fi
  # load the decision model now, in the background, so the first request doesn't wait for it
  if [ -n "${SWAPARANG_DECISION_MODEL:-}" ] && curl -sf http://127.0.0.1:11434/api/tags >/dev/null; then
    curl -s http://127.0.0.1:11434/api/generate -d "{\"model\":\"$SWAPARANG_DECISION_MODEL\",\"keep_alive\":\"${OLLAMA_KEEP_ALIVE:-24h}\"}" >/dev/null 2>&1 &
  fi
  echo "Swaparang: local models from data/models.env (${SWAPARANG_DECISION_MODEL:-${SWAPARANG_TEXT_MODEL:-?}}, embeddings ${LMSTUDIO_EMBED_MODEL:-?})"
fi
if [ -n "${CODESPACE_NAME:-}" ]; then
  echo "Swaparang: open https://${CODESPACE_NAME}-${PORT:-8787}.${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN:-app.github.dev} (private: only you, signed in to GitHub)"
fi
exec npm run dev
