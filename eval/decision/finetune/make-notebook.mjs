// Builds the Colab notebook (train data built in): node eval/decision/finetune/make-notebook.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
const here = path.dirname(fileURLToPath(import.meta.url));
const train = fs.readFileSync(path.join(here, "train.jsonl"), "utf8");
const val = fs.readFileSync(path.join(here, "val.jsonl"), "utf8");
// Kaggle caps a notebook at 1 MB, so the data goes in gzipped + base64 (it is very repetitive)
const packed = (s) => zlib.gzipSync(s, { level: 9 }).toString("base64").match(/.{1,100}/g).join("\n");

const md = (s) => ({ cell_type: "markdown", metadata: {}, source: s });
const code = (s) => ({ cell_type: "code", metadata: {}, execution_count: null, outputs: [], source: s });

const cells = [
  md(`# Swaparang decision model: fine-tune Gemma 4 E2B (LoRA)
Teaches Gemma 4 E2B Swaparang's two questions ("is this word personal?" and "what kind?"). The answer is one letter.
All example sentences are made up. No word from Swaparang's test sets is in here, so the test scores stay honest.

Colab: **Runtime → Change runtime type → T4 GPU**, then **Run all**. Kaggle: GPU T4 + Internet on, then **Save Version → Save & Run All**. About 20–30 minutes in total.`),
  code(`%%capture
!pip install -q unsloth
!pip install -q --upgrade unsloth_zoo`),
  code(`import base64, gzip
def unpack(name, b64): open(name, "wb").write(gzip.decompress(base64.b64decode(b64)))
unpack("train.jsonl", """
${packed(train)}
""")
unpack("val.jsonl", """
${packed(val)}
""")
!wc -l train.jsonl val.jsonl`),
  code(`import os
os.environ["CUDA_VISIBLE_DEVICES"] = "0"   # Kaggle gives two T4s; Unsloth trains on one
from unsloth import FastModel
import torch, json
model, tokenizer = FastModel.from_pretrained(
    model_name = "unsloth/gemma-4-E2B-it",
    max_seq_length = 1024,
    load_in_4bit = False,   # 16-bit LoRA: E2B fits a T4
    full_finetuning = False,
)
from unsloth.chat_templates import get_chat_template
tokenizer = get_chat_template(tokenizer, chat_template = "gemma-4")  # the non-thinking template
# FastModel gives a multimodal processor; the text tokenizer sits inside it
tok = getattr(tokenizer, "tokenizer", tokenizer)
tok.chat_template = getattr(tokenizer, "chat_template", None) or tok.chat_template
render = lambda msgs, gen: tok.apply_chat_template(msgs, tokenize = False, add_generation_prompt = gen)
print(render([{"role": "user", "content": "hi"}], True))`),
  md("## Score before training\nReads the first answer token's probabilities for the option letters, the same way Swaparang does."),
  code(`val = [json.loads(l) for l in open("val.jsonl") if l.strip()]
LETTERS = "ABCDE"
letter_ids = {L: tok.convert_tokens_to_ids(L) for L in LETTERS}
print(letter_ids)

@torch.no_grad()
def score(rows, limit = None):
    model.eval()
    ok = yn = yn_ok = miss = flag = 0
    for r in rows[:limit]:
        msgs, gold = r["messages"][:-1], r["messages"][-1]["content"]
        n = sum(1 for L in LETTERS if f"\\n{L}) " in "\\n" + r["messages"][1]["content"])  # options in this question
        ids = tok(render(msgs, True), return_tensors = "pt", add_special_tokens = False).to("cuda")
        logits = model(**ids).logits[0, -1]
        probs = torch.softmax(torch.stack([logits[letter_ids[L]] for L in LETTERS[:n]]).float(), 0)
        said = LETTERS[int(probs.argmax())]
        ok += said == gold
        if "a person's name or nickname" in r["messages"][1]["content"]:
            yn += 1; yn_ok += said == gold
            miss += gold == "B" and said == "A"; flag += gold == "A" and said == "B"
    print(f"all {ok}/{len(rows[:limit])} right | yes/no {yn_ok}/{yn} right, {miss} missed, {flag} false flags")
score(val)`),
  md("## Add LoRA adapters and train"),
  code(`model = FastModel.get_peft_model(
    model,
    finetune_vision_layers = False, finetune_language_layers = True,
    finetune_attention_modules = True, finetune_mlp_modules = True,
    r = 16, lora_alpha = 16, lora_dropout = 0, bias = "none", random_state = 3407,
)
from datasets import load_dataset
ds = load_dataset("json", data_files = {"train": "train.jsonl", "val": "val.jsonl"})
fmt = lambda b: {"text": [render(m, False).removeprefix("<bos>") for m in b["messages"]]}
ds = ds.map(fmt, batched = True)
print(ds["train"][0]["text"][-300:])`),
  code(`from trl import SFTTrainer, SFTConfig
trainer = SFTTrainer(
    model = model, tokenizer = tokenizer,
    train_dataset = ds["train"], eval_dataset = ds["val"],
    args = SFTConfig(
        dataset_text_field = "text", max_seq_length = 1024,
        per_device_train_batch_size = 4, gradient_accumulation_steps = 2,
        num_train_epochs = 2, learning_rate = 1e-4, warmup_steps = 10,
        lr_scheduler_type = "linear", optim = "adamw_8bit", weight_decay = 0.01,
        logging_steps = 10, eval_strategy = "steps", eval_steps = 100,
        seed = 3407, report_to = "none",
    ),
)
from unsloth.chat_templates import train_on_responses_only
trainer = train_on_responses_only(trainer, instruction_part = "<|turn>user\\n", response_part = "<|turn>model\\n")
# check: only the answer letter is trained on
print(repr(tok.decode([t for t in trainer.train_dataset[0]["labels"] if t != -100])))`),
  code(`stats = trainer.train()`),
  md("## Score after training"),
  code(`score(val)`),
  md("## Export for Ollama (GGUF, Q4_0)\nTakes about 10 minutes. The file appears in the Files panel on the left (folder `cloak-gemma4-e2b`)."),
  code(`model.save_pretrained("cloak-gemma4-e2b-lora")   # the small LoRA adapter, as a backup
tokenizer.save_pretrained("cloak-gemma4-e2b-lora")
# build in /tmp: the 16-bit merge is ~10 GB, too big for Kaggle's 20 GB output folder alongside the GGUF
model.save_pretrained_gguf("/tmp/cloak-gemma4-e2b", tokenizer, quantization_method = "q4_0")   # Q4_0 runs fastest on ARM CPUs (same as Google's QAT build)
import glob, shutil
os.makedirs("cloak-gemma4-e2b", exist_ok = True)
for f in glob.glob("/tmp/cloak-gemma4-e2b*/**/*.gguf", recursive = True) + glob.glob("/tmp/*.gguf"):
    if "q4_0" in f.lower(): shutil.copy(f, "cloak-gemma4-e2b/")
!ls -la cloak-gemma4-e2b /tmp/cloak-gemma4-e2b*`)
];

const nb = { nbformat: 4, nbformat_minor: 5, metadata: { accelerator: "GPU", colab: { provenance: [], gpuType: "T4" }, kernelspec: { name: "python3", display_name: "Python 3" }, language_info: { name: "python" } }, cells };
fs.writeFileSync(path.join(here, "cloak_gemma4_e2b_finetune.ipynb"), JSON.stringify(nb, null, 1));
console.log("wrote cloak_gemma4_e2b_finetune.ipynb", Math.round(JSON.stringify(nb).length / 1024), "KB");
