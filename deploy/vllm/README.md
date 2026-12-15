# Swaparang's decision model on vLLM (many users at once)

Ollama and llama.cpp answer one or a few questions at a time, which is fine for a demo on a CPU VM.
With many users, each message asks the decision model several short questions, and they queue up.
[vLLM](https://github.com/vllm-project/vllm) batches all the questions in flight on a GPU (continuous
batching) and caches the start every question shares (prefix caching), so many users' questions are
answered together.

Swaparang needs no code change: vLLM speaks the OpenAI API, returns the `logprobs` the decision model
reads (one forward pass per question), and refuses `reasoning_effort: "none"`, which Swaparang then stops
sending. This is covered by test 73.

## Where it runs

| Setup | Use |
|---|---|
| Oracle demo VM (ARM, CPU only) | Keep Ollama or the `llamacpp` profile. vLLM is built for GPUs and is slower on CPU. |
| Swaparang and vLLM on one NVIDIA GPU machine | `deploy/oracle/docker-compose.yml` with `COMPOSE_PROFILES=vllm` (see `.env.example` there). vLLM stays on the compose network. |
| vLLM on its own GPU machine | This folder. Swaparang points at it over a private network or VPN. |

## Run it on a GPU host

Needs Docker, an NVIDIA driver and the
[NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/install-guide.html).
A Gemma 4 E2B-class model fits on one 16-24 GB GPU.

1. Put the model in `./models/decision`: the **merged safetensors** fine-tune (`config.json`,
   `*.safetensors`, tokenizer files), not the GGUF file llama.cpp uses. Or name a Hugging Face repo
   in `VLLM_MODEL` (plus `HF_TOKEN` for gated models).
2. `cp .env.example .env`, `chmod 600 .env`, then set:
   - `VLLM_API_KEY`, from `openssl rand -hex 32`;
   - `VLLM_BIND`, this host's **private LAN or VPN address** (for example its Tailscale `100.x` address).
     Never `0.0.0.0` on a machine with a public IP: the model reads prompts before they are cloaked.
3. `docker compose up -d`. The first start downloads the image and loads the model, which takes a few minutes.
   Check it from the Swaparang machine with
   `curl -H "Authorization: Bearer $VLLM_API_KEY" http://<VLLM_BIND>:8000/v1/models`.

## Point Swaparang at it

In Swaparang's environment (`deploy/oracle/.env`):

```
DECISION_URL=http://<private-or-vpn-address>:8000/v1
DECISION_MODEL=cloak-decision        # SERVED_MODEL_NAME here
DECISION_KEY=<the VLLM_API_KEY>
DECISION_CONCURRENCY=32              # questions in flight at once; vLLM batches them
```

Then run `docker compose up -d` there. The `ollama-pull` service skips the decision model when
`DECISION_URL` is set.

Swaparang accepts a decision model on this machine, a compose service, RFC 1918 addresses
(10/8, 172.16/12, 192.168/16) or VPN carrier-grade NAT addresses (100.64/10). A public address is refused
unless you set `SWAPARANG_DECISION_ALLOW_REMOTE=1`. Do that only for a host you control, behind TLS.

## Tuning

| Variable | Default | Meaning |
|---|---|---|
| `VLLM_MAX_NUM_SEQS` | 128 | Most requests batched at once |
| `VLLM_MAX_MODEL_LEN` | 2048 | A question is about 250 tokens. A short context leaves GPU memory for more parallel requests. |
| `VLLM_GPU_MEMORY` | 0.85 | Share of GPU memory vLLM takes |
| `VLLM_GPUS` | 1 | GPUs to reserve |
| `DECISION_CONCURRENCY` (Swaparang) | 4 | Raise to 16-64 with vLLM. Keep 1 for llama.cpp on 4 CPU cores. |
| `DECISION_BUDGET_MS` (Swaparang) | 25000 | Time for all questions about one text. Words not answered in time are cloaked. |
| `DECISION_MAX_WORDS` (Swaparang) | 40 | Most words asked about in one text. A GPU has room for more, e.g. 200. |
| `DECISION_EXCERPT_CHARS` (Swaparang) | 80 | Characters shown each side of a word. |
