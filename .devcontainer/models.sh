#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Optional: small local models for Swaparang in a codespace (or any Linux dev container), on CPU.
#
#   bash .devcontainer/models.sh
#
# Installs Ollama (from ollama.com) if it is missing, pulls a small chat model and an embedding
# model (about 1.3 GB together by default), and writes data/models.env. Then start.sh serves them and
# points Swaparang at them: workbench chat (LM Studio provider), V2 embeddings, the local injection guard,
# the text model for typed prompts and the column classifier. Nothing leaves the codespace.
#
# Pick other models with SWAPARANG_LOCAL_CHAT_MODEL / SWAPARANG_LOCAL_EMBED_MODEL (Ollama names).
# A 2-core codespace answers in seconds per call; 4 cores or more is better.
set -euo pipefail
cd "$(dirname "$0")/.."
CHAT_MODEL="${SWAPARANG_LOCAL_CHAT_MODEL:-${CLOAK_LOCAL_CHAT_MODEL:-qwen2.5:1.5b}}"
EMBED_MODEL="${SWAPARANG_LOCAL_EMBED_MODEL:-${CLOAK_LOCAL_EMBED_MODEL:-nomic-embed-text}}"
OLLAMA="http://127.0.0.1:11434"

if ! command -v ollama >/dev/null 2>&1; then
  # The Ollama installer unpacks a .tar.zst archive; the devcontainer image has no zstd
  if ! command -v zstd >/dev/null 2>&1; then
    echo "Installing zstd (needed by the Ollama installer) ..."
    sudo apt-get update -qq && sudo apt-get install -y -qq zstd
  fi
  echo "Installing Ollama from https://ollama.com/install.sh ..."
  curl -fsSL https://ollama.com/install.sh | sh
fi
if ! curl -sf "$OLLAMA/api/tags" >/dev/null; then
  OLLAMA_KEEP_ALIVE="${OLLAMA_KEEP_ALIVE:-24h}" nohup ollama serve >/tmp/ollama.log 2>&1 &
  for _ in $(seq 1 30); do curl -sf "$OLLAMA/api/tags" >/dev/null && break; sleep 1; done
fi
ollama pull "$CHAT_MODEL"
ollama pull "$EMBED_MODEL"

mkdir -p data
cat >data/models.env <<EOF
# Written by .devcontainer/models.sh; read by .devcontainer/start.sh. Delete this file to turn local models off.
LMSTUDIO_BASE_URL=$OLLAMA/v1
LMSTUDIO_EMBED_MODEL=$EMBED_MODEL
LMSTUDIO_GUARD_MODEL=$CHAT_MODEL
LMSTUDIO_GUARD_TIMEOUT_MS=60000
# SemIf-style decision model for typed text (gateway, MCP, workbench): one-token answers, read from logprobs
SWAPARANG_DECISION_URL=$OLLAMA/v1
SWAPARANG_DECISION_MODEL=$CHAT_MODEL
SWAPARANG_DECISION_TIMEOUT_MS=60000
# The text model is the other option for typed text. Both at once is slow on a 2-core codespace.
# SWAPARANG_TEXT_MODEL_URL=$OLLAMA/v1
# SWAPARANG_TEXT_MODEL=$CHAT_MODEL
# SWAPARANG_TEXT_MODEL_TIMEOUT_MS=60000
SWAPARANG_CLASSIFIER_URL=$OLLAMA/v1
SWAPARANG_CLASSIFIER_MODEL=$CHAT_MODEL
EOF

echo
echo "Local models ready: chat/guard/decision/classifier = $CHAT_MODEL, embeddings = $EMBED_MODEL"
echo "Restart Swaparang to use them: stop the 'swaparang' terminal (Ctrl+C), then run: bash .devcontainer/start.sh"
