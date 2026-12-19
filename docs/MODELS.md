# Choosing and running your model

Lumispec talks to any llama.cpp-compatible model through llama-server (or to Claude through the
Models menu). This guide has the launch scripts used to develop it on an RTX 5090 (32 GB), what each
flag is for, and how to choose between one large context window and several slots. Developer
detail — slots, KV cache sizes, VRAM measurements, crash history — is in
[`dev/LLM_SERVER.md`](dev/LLM_SERVER.md).

## Slot layout: one large window or four slots

A **slot** is one conversation the server can generate for at a time. Each slot costs about
0.6 GB of VRAM just to exist, before any context is stored in it.

| | One slot (recommended) | Four slots |
|---|---|---|
| Flags | `--parallel 1 --ctx-size 114688` | `--parallel 4 --kv-unified --ctx-size 64000` |
| Window | 112K tokens | 64K tokens shared by the four slots: one conversation may use all of it, together they cannot exceed it |
| Conversations generating at once | 1; the others wait their turn | up to 4 while they fit in the 64K together; otherwise one after the other |
| Returning to an earlier conversation | 4 tokens re-processed | the whole prompt re-processed (3,701 of 3,701 in the same test) |
| VRAM, 27B model at Q6 | 30.0 GB (measured) | 29.6 GB (measured) |

Both fit an RTX 5090 (32 GB). Three extra slots cost about 1.8 GB, which is what the 112K window
is paid with: on this card it is four slots or a large window, not both.

- **`--kv-unified` matters with `--parallel 4`.** Without it the server splits `--ctx-size` by the
  slot count: 64000 becomes about 16K per slot, too little for this app's tool runs.
- **No `--parallel` at all** gives the same four-slot shared layout: the server picks 4 slots and
  turns the shared pool on by itself.

The app needs no change for either layout: it reads the window from the live slot. The complete
launch scripts are below.

---

## Launch scripts

Any llama.cpp-compatible GGUF works. The three launch scripts below are the ones actually used to develop this app on an RTX 5090 (32 GB); copy one into a file, `chmod +x`, and run it in a separate terminal before `npm start`. The server defaults to `http://localhost:8080`, the address of the default llama.cpp entry in the Models menu.

### Qwen3.8-27B (recommended — this is what we run)

Qwen is the recommended backend — it's the most reliable with this app's prompt-based tool-calling
protocol and reasoning (`reasoning_content`) handling. The script runs the recommended layout: one
slot with a 112K window.

The app asks each model for tool calls in the syntax its chat template was trained on — `<tool_call>`
JSON for Qwen3-era and most other models, `<function=…>` XML for Qwen3-Coder, Qwen3.5+ and Qwen4 —
read from llama-server when it starts and whenever the model changes (keep `--jinja` on). Models
whose template addresses each message to a recipient (`to=self`, `to=commentary`, `to=<tool>`, as
Muse Glimmer 1.5 does) are recognised too and shown as **JSON in channels**. The Llama Dashboard's
Model card shows which one is in use. `TOOL_CALL_FORMAT=json|xml|channels` in `.env` is a last
resort, used only when no chat template can be read; a template read always wins.

```bash
#!/bin/bash
# Qwen3.8-27B on an RTX 5090 — one slot, 112K window
export CUDA_VISIBLE_DEVICES=0            # pin the RTX 5090

./llama.cpp/build/bin/llama-server \
  -hf unsloth/Qwen3.8-27B-GGUF:Q6_K_XL \
  --n-gpu-layers 99 \
  --ctx-size 114688 \
  --parallel 1 \
  --flash-attn on \
  --cache-type-k q8_0 \
  --cache-type-v q8_0 \
  --spec-default \
  --spec-type draft-mtp \
  --temp 1.0 \
  --top-p 0.95 \
  --top-k 20 \
  --min-p 0.0 \
  --jinja \
  --port 8080
```

Why these flags matter for this app:

| Flag | Why |
|---|---|
| `--ctx-size 114688` | The whole context budget derives from this. The tool loops read the live slot's `n_ctx` and start winding down at 80% (~92K tokens), trimming old tool results. Change it and the budget follows — no code change, no `.env` edit. |
| `--parallel 1` | One slot. Without it llama-server starts 4 slots at about 600 MiB each, and a 112K window then fails to load on a 32 GB card (`CUDA error: out of memory`). |
| `--cache-type-k q8_0` / `--cache-type-v q8_0` | Quantized KV cache — what makes a 112K window (3.7 GiB) fit alongside a Q6 27B. Requires `--flash-attn on`, so keep that explicit rather than relying on `auto`. |
| `--spec-default` + `--spec-type draft-mtp` | Multi-token-prediction speculative decoding. Long tool loops are the dominant workload here, and the speedup is most visible on them. |
| `--jinja` | Applies the model's own embedded chat template. Non-negotiable — see the warning below. |

Sampling values are Qwen's own recommendations (`temp 1.0`, `top-p 0.95`, `top-k 20`, `min-p 0.0`).

**VRAM.** The 30.0 GB figure in the slot table above was measured with the Defiance weights
(25.9 GB file, no vision projector). This script has not been measured at 112K: its weights are
25.3 GB, and `-hf` also loads the repo's 0.9 GB vision projector, so expect about 0.3 GB more. If
the server fails to allocate, lower `--ctx-size`: `--ctx-size 64000` with `--parallel 1` is
estimated at about 28 GB.

> ⚠️ **Stability history.** The long multi-step tool flows behind the stock Qwen weights were run
> with `--ctx-size 64000` and no `--parallel` (4 slots sharing the window). The one-slot 112K
> layout has been the daily configuration since 2026-11-14, with the Defiance weights below. A
> tuned variant — `UD-Q6_K_XL`, `--ctx-size 65536`, `-np 1`, `--spec-draft-n-max 3`,
> `--cache-reuse 256` — produced an `NVRM: Xid 8` GPU channel hang under a tool-heavy session
> (2026-08-29 10:31, RC watchdog, llama-server killed, no reboot needed). One fault is not a
> controlled experiment, and `CRASH.md` records an earlier `Xid 79` on a different config, so the
> card's stability under sustained inference load is its own open question. Change one flag at a
> time and watch `journalctl -k | grep Xid`.

### Qwen3.8-27B Defiance (uncensored variant, 40 reasoning modes)

Same 27B Qwen3.8 architecture as above, different weights and a different chat template.
[`ttindall/Qwen3.8-27B-Defiance-Uncensored-MTP-GGUF`](https://huggingface.co/ttindall/Qwen3.8-27B-Defiance-Uncensored-MTP-GGUF)
packages two community pieces: HauhauCS's refusal-removed Qwen3.8-27B weights (byte-identical to the
upstream release) and DavidAU's "Turbo-Brilliance" chat template, which turns 40 named reasoning
constructs — `coder`, `einstein` (a 20-agent panel), `socrates`, `house`, `joker`, … — into a
one-word switch. Apache-2.0. The `Q6_K_P` quant is 25.9 GB.

> ⚠️ **This model is uncensored.** The weights have refusals removed and every mode's system turn
> tells the model to answer without disclaimers. It will write what other models decline to. You are
> responsible for what you generate.

```bash
#!/bin/bash
# run-defiance-server-5090-p1.sh — Qwen3.8-27B Defiance Uncensored (MTP)
# Single slot, ~112K context (--parallel 1, --ctx-size 114688) — max that fits on 32GB with Q6_K_P.
# Uses the MTP head fused into the main GGUF (blk.64.nextn.*).
# Do NOT add -hfd ...:FastMTP-32K: that draft has a 32K-trimmed vocab (FR-Spec)
# and needs d2t remapping that mainline draft-mtp does not support.
export CUDA_VISIBLE_DEVICES=0

TEMPLATE=./defiance-27b.jinja
if [ ! -f "$TEMPLATE" ]; then
  hf download ttindall/Qwen3.8-27B-Defiance-Uncensored-MTP-GGUF defiance-27b.jinja --local-dir .
fi

./llama.cpp/build/bin/llama-server \
  --jinja \
  --chat-template-file "$TEMPLATE" \
  -hf ttindall/Qwen3.8-27B-Defiance-Uncensored-MTP-GGUF:Q6_K_P \
  --n-gpu-layers 99 \
  --ctx-size 114688 \
  --parallel 1 \
  --flash-attn on \
  --cache-type-k q8_0 \
  --cache-type-v q8_0 \
  --spec-type draft-mtp \
  --spec-draft-n-max 3 \
  --spec-draft-p-min 0 \
  --reasoning on \
  --reasoning-format deepseek \
  --reasoning-budget 16384 \
  --temp 0.7 \
  --top-p 0.95 \
  --top-k 64 \
  --min-p 0.05 \
  --repeat-penalty 1.0 \
  --port 8080
```

Run it from the directory that contains `llama.cpp/` — every path is relative. The first run
downloads the template with the `hf` CLI (`pip install huggingface_hub`) and pulls the 25.9 GB GGUF
into the Hugging Face cache. This is the script run daily on the RTX 5090: llama-server holds
30.0 GB (30.9 GB on the card with a desktop running).

What differs from the stock Qwen script, and why:

| Flag | Why |
|---|---|
| `--chat-template-file defiance-27b.jinja` | The modes live in the template, not the weights. The GGUF embeds an earlier copy; the file from the repo adds two post-release fixes (the preamble switch and a readable error for a bad mode name). Any other template drops every mode and you are left with plain uncensored Qwen. |
| `--spec-type draft-mtp` with **no** draft model | The MTP head is fused into the main GGUF as `blk.64.nextn.*`, so speculative decoding needs no second file. The repo also ships a `FastMTP-32K` draft GGUF — **do not** pass it via `-hfd`. Its vocabulary is trimmed to 32K entries (FR-Spec) and needs a draft-to-target token remap that mainline llama.cpp's `draft-mtp` does not implement. |
| `--spec-draft-n-max 3` / `--spec-draft-p-min 0` | The model card's recommended draft settings. Note these are explicit where the stock script uses `--spec-default`. |
| `--reasoning on` + `--reasoning-format deepseek` | Forces the thinking block on and returns it in `message.reasoning_content` — the exact field this app streams as the "Thinking" panel and sends back when **Retain** is on. |
| `--reasoning-budget 16384` | Caps one response's thinking at 16K tokens. The app's 80% wind-down measures the *prompt*, not the current generation, so without this cap a single long think could still run the slot into the wall. |
| `temp 0.7`, `top-k 64`, `min-p 0.05`, `repeat-penalty 1.0` | The model card's sampling. Different from Qwen's stock recommendations (`temp 1.0`, `top-k 20`, `min-p 0.0`), so don't carry the values across. |

**Picking a mode.** Type a tag anywhere in a user message: `{REASON:coder}` for thinking mode,
`{REASON:icoder}` (an `i` prefix) for the faster instruct form without a thinking block,
`{REASON:help}` for DavidAU's own menu. The template strips the tag, applies the last one it finds,
and keeps that mode for the rest of the chat. With no tag it runs `xhigh`, the stock Qwen3.8 default.
The modes, from the model card:

| Group | Modes |
|---|---|
| Native | `xhigh` (default), `medium`, `low`, `off`, `help` |
| Frameworks | `omni`, `deeptree`, `hyper`, `socrates`, `logic`, `ultra` |
| Frameworks, xhigh-boosted | `xomni`, `xdeeptree`, `xhyper`, `xsocrates`, `xlogic`, `xeinstein`, `xspoon` |
| Panels | `einstein` (20 agents), `spoon` (5 experts), `holodeck` |
| Specialists | `prompt`, `007`, `musk`, `curie`, `joe` |
| Characters | `pkd`, `neo`, `stark`, `matlock`, `house`, `vader`, `joker`, `quinn` |
| Supers | `brainstorm`, `business`, `coder`, `comedy`, `story`, `teacher` |

How it fits this app:

- **System prompt.** The template prepends the mode's instructions to the app's own system prompt in
  the same system turn, so the tool protocol, routing rules and precision rules are all still there.
  It raises an error on any system message after the first; the app sends exactly one, so that is fine.
- **Mode cost.** `xhigh` and `low` add one sentence; `medium` adds nothing. The persona and super
  modes (`coder`, `teacher`, `house`, …) are 2,500–3,600 tokens of system prompt on **every** turn.
  Because that text lands in message one, switching modes mid-chat also invalidates the slot's KV
  cache prefix — start a new chat when you switch, as the model card advises.
- **Tool calls.** The template carries Qwen's native XML `<function=…>` tool format, but this app
  never sends a `tools` array — it uses its own prompt-based JSON `<tool_call>` protocol — so that
  path is never rendered. Nothing changes on the app side.
- **Retain.** The template renders `reasoning_content` for every assistant message, same as stock
  Qwen3.8, so the Retain toggle works unchanged.

> ⚠️ **Fewer hours behind it.** This script has fewer long tool-flow hours behind it than the stock
> Qwen weights have. It also includes `--spec-draft-n-max 3`, one of the flags present in
> the variant that produced the `Xid 8` hang described in that section. The model author tested only
> `IQ4_XS` on a 24 GB card and has not run `Q6_K_P` at all. The same rule applies: change one flag at
> a time and watch `journalctl -k | grep Xid`. If 25.9 GB of weights plus the 112K KV cache
> (3.7 GiB) does not fit your card, lower `--ctx-size`; the app's context budget follows the live
> slot automatically.

### Gemma (alternative)

You can run Gemma instead. It works, but Qwen is preferred for tool-heavy workflows — Gemma is noticeably less consistent at emitting well-formed `<tool_call>` blocks over long multi-round runs.

```bash
#!/bin/bash
export CUDA_VISIBLE_DEVICES=0            # pin the RTX 5090

./llama.cpp/build/bin/llama-server \
  -hf unsloth/gemma-4-26B-A4B-it-GGUF:UD-Q8_K_XL \
  --jinja \
  -ngl 99 \
  --parallel 1 \
  --ctx-size 60000 \
  --flash-attn on \
  --temp 1.0 \
  --top-p 0.95 \
  --top-k 64 \
  --host 0.0.0.0 \
  --port 8080
```

> ⚠️ **Always pass `--jinja`.** It applies the model's own embedded chat template. Do **not** substitute `--chat-template gemma` — that forces llama.cpp's legacy built-in template, which mismatches newer Gemma models and causes leaked control tokens (e.g. stray `<|channel|>`/`thought` fragments) and occasional language flips in the output. If you add quantized KV cache (`--cache-type-v q8_0`) to any of these, `--flash-attn on` is required.

Lower `--ctx-size` if you run out of VRAM — the app adapts automatically, since the context budget is read from the live slot rather than hardcoded. Smaller GPUs can drop to `unsloth/Qwen3-8B-GGUF:Q6_K` at a 24–32K window.

---
