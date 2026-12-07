#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Starts Cloak in a GitHub Codespace (or any dev container) with its data kept in ./data (git-ignored).
# The vault passphrase comes from the CLOAK_VAULT_PASSPHRASE Codespaces secret, or else a random one
# made once and stored next to the vault (readable only by you).
set -euo pipefail
cd "$(dirname "$0")/.."
export CLOAK_VAULT_PATH="${CLOAK_VAULT_PATH:-$PWD/data/vault/vault.enc.json}"
mkdir -p "$(dirname "$CLOAK_VAULT_PATH")"
if [ -z "${CLOAK_VAULT_PASSPHRASE:-}" ]; then
  key="$(dirname "$CLOAK_VAULT_PATH")/.passphrase"
  if [ ! -s "$key" ]; then
    (umask 077 && head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$key")
  fi
  CLOAK_VAULT_PASSPHRASE="$(cat "$key")"
  export CLOAK_VAULT_PASSPHRASE
fi
[ -f dist/server.js ] || npm run build
# Local models set up by .devcontainer/models.sh: serve them and point Cloak at them (secrets still win)
if [ -f data/models.env ]; then
  while IFS='=' read -r k v; do
    case "$k" in '' | \#*) continue ;; esac
    [ -n "${!k:-}" ] || export "$k=$v"
  done <data/models.env
  if command -v ollama >/dev/null 2>&1 && ! curl -sf http://127.0.0.1:11434/api/tags >/dev/null; then
    nohup ollama serve >/tmp/ollama.log 2>&1 &
  fi
  echo "Cloak: local models from data/models.env (${CLOAK_DECISION_MODEL:-${CLOAK_TEXT_MODEL:-?}}, embeddings ${LMSTUDIO_EMBED_MODEL:-?})"
fi
if [ -n "${CODESPACE_NAME:-}" ]; then
  echo "Cloak: open https://${CODESPACE_NAME}-${PORT:-8787}.${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN:-app.github.dev} (private: only you, signed in to GitHub)"
fi
exec npm run dev
