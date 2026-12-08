// Builds the Colab notebook (train data built in): node eval/decision/finetune/make-notebook.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const train = fs.readFileSync(path.join(here, "train.jsonl"), "utf8");
const val = fs.readFileSync(path.join(here, "val.jsonl"), "utf8");

const md = (s) => ({ cell_type: "markdown", metadata: {}, source: s });
const code = (s) => ({ cell_type: "code", metadata: {}, execution_count: null, outputs: [], source: s });

const cells = [
  md(`# Cloak decision model: fine-tune Gemma 4 E2B (LoRA)
Teaches Gemma 4 E2B Cloak's two questions ("is this word personal?" and "what kind?"). The answer is one letter.
All example sentences are made up. No word from Cloak's test sets is in here, so the test scores stay honest.

**Runtime → Change runtime type → T4 GPU**, then **Runtime → Run all**. About 20–30 minutes in total.`),
  code(`%%capture
!pip install -q unsloth
!pip install -q --upgrade unsloth_zoo`),
  code(`%%writefile train.jsonl
${train}`),
  code(`%%writefile val.jsonl
${val}`),
  code(`from unsloth import FastModel
import torch, json
model, tokenizer = FastModel.from_pretrained(
    model_name = "unsloth/gemma-4-E2B-it",
    max_seq_length = 1024,
    load_in_4bit = False,   # 16-bit LoRA: E2B fits a T4
    full_finetuning = False,
)
from unsloth.chat_templates import get_chat_template
tokenizer = get_chat_template(tokenizer, chat_template = "gemma-4")  # the non-thinking template`),
  md("## Score before training\nReads the first answer token's probabilities for the option letters, the same way Cloak does."),
  code(`val = [json.loads(l) for l in open("val.jsonl") if l.strip()]
LETTERS = "ABCDE"
letter_ids = {L: tokenizer.convert_tokens_to_ids(L) for L in LETTERS}

@torch.no_grad()
def score(rows, limit = None):
    model.eval()
    ok = yn = yn_ok = miss = flag = 0
    for r in rows[:limit]:
        msgs, gold = r["messages"][:-1], r["messages"][-1]["content"]
        n = sum(1 for L in LETTERS if f"\\n{L}) " in "\\n" + r["messages"][1]["content"])  # options in this question
        ids = tokenizer.apply_chat_template(msgs, add_generation_prompt = True, tokenize = True, return_dict = True, return_tensors = "pt").to("cuda")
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
fmt = lambda b: {"text": [tokenizer.apply_chat_template(m, tokenize = False, add_generation_prompt = False).removeprefix("<bos>") for m in b["messages"]]}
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
print(repr(tokenizer.decode([t for t in trainer.train_dataset[0]["labels"] if t != -100])))`),
  code(`stats = trainer.train()`),
  md("## Score after training"),
  code(`score(val)`),
  md("## Export for Ollama (GGUF, 4-bit)\nTakes about 10 minutes. The file appears in the Files panel on the left (folder `cloak-gemma4-e2b`)."),
  code(`model.save_pretrained("cloak-gemma4-e2b-lora")   # the small LoRA adapter, as a backup
tokenizer.save_pretrained("cloak-gemma4-e2b-lora")
model.save_pretrained_gguf("cloak-gemma4-e2b", tokenizer, quantization_method = "q4_k_m")
!ls -la cloak-gemma4-e2b`)
];

const nb = { nbformat: 4, nbformat_minor: 5, metadata: { accelerator: "GPU", colab: { provenance: [], gpuType: "T4" }, kernelspec: { name: "python3", display_name: "Python 3" }, language_info: { name: "python" } }, cells };
fs.writeFileSync(path.join(here, "cloak_gemma4_e2b_finetune.ipynb"), JSON.stringify(nb, null, 1));
console.log("wrote cloak_gemma4_e2b_finetune.ipynb", Math.round(JSON.stringify(nb).length / 1024), "KB");
