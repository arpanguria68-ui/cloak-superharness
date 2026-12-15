#!/bin/sh
# Reruns every set whose run failed, after loading its model with a long timeout first.
cd ~/decision-bench
for err in out/*.err; do
  [ -s "$err" ] || continue
  base=$(basename "$err" .err)           # e.g. gemma4_e2b-holdout
  set=${base##*-}
  safe=${base%-*}
  m=$(echo "$safe" | sed 's/_/:/')       # first "_" was the ":" of the tag
  echo "$(date +%T) warm $m"
  sudo docker exec cloak-cloak-1 node -e "fetch('http://ollama:11434/v1/chat/completions',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'$m',max_tokens:1,messages:[{role:'user',content:'hi'}]}),signal:AbortSignal.timeout(600000)}).then(r=>console.log('warm',r.status))"
  echo "$(date +%T) rerun $m $set"
  sudo docker exec -e SWAPARANG_DECISION_MODEL="$m" -e SWAPARANG_DECISION_THRESHOLD=0.3 -e SWAPARANG_DECISION_METHOD=logprobs \
    cloak-cloak-1 node /tmp/bench/bench-qwen.mjs "/tmp/bench/$set.json" > "out/$base.json" 2> "$err"
  [ "$m" != "qwen2.5:3b" ] && sudo docker exec cloak-ollama-1 ollama stop "$m"
done
echo "$(date +%T) RERUN_DONE"
