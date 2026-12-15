#!/bin/sh
# Runs Swaparang's two decision questions over the four case sets for each model, inside the cloak container.
cd ~/decision-bench
mkdir -p out
for m in qwen2.5:3b gemma3:4b gemma4:e2b nemotron-3.5-bolt:e4b nemotron-3-nano:4b qwen3.5:4b; do
  safe=$(echo "$m" | tr ':/' '__')
  for s in holdout cases heldout dev; do
    echo "$(date +%T) $m $s"
    sudo docker exec -e SWAPARANG_DECISION_MODEL="$m" -e SWAPARANG_DECISION_THRESHOLD=0.3 -e SWAPARANG_DECISION_METHOD=logprobs \
      cloak-cloak-1 node /tmp/bench/bench-qwen.mjs "/tmp/bench/$s.json" > "out/$safe-$s.json" 2> "out/$safe-$s.err"
  done
  # free the memory before the next model; the live model (qwen2.5:3b) stays loaded
  [ "$m" != "qwen2.5:3b" ] && sudo docker exec cloak-ollama-1 ollama stop "$m"
done
echo "$(date +%T) BENCH_DONE"
