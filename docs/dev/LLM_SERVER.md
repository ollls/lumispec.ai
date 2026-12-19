# LLM server: configuration, slots, VRAM, stability

> Developer reference moved out of CLAUDE.md on 2026-12-13. Detail, history and measurements; CLAUDE.md keeps only the rules and pointers.

## LLM Server Configuration
Running Qwen3.8-27B (dense) on RTX 5090 (recommended backend; Gemma also supported — see README
"Choosing & running your model"). This is the configuration proven stable over long multi-step tool
flows — see the stability note below before adding flags:

```bash
export CUDA_VISIBLE_DEVICES=0  # Ensure RTX 5090 is used

./llama.cpp/build/bin/llama-server \
  -hf unsloth/Qwen3.8-27B-GGUF:Q6_K_XL \
  --n-gpu-layers 99 \
  --ctx-size 64000 \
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

**Recommended layout on the RTX 5090 since 2026-11-14: one slot, 112K window** — the same script
with `--ctx-size 114688 --parallel 1` (run daily as `~/run-defiance-server-5090-p1.sh` with the
Defiance `Q6_K_P` weights). It trades parallel generation for context; see **Slots, window and
VRAM** below for the measurements.

Notes that matter for the code:
- **`--ctx-size`** is the source of truth for the context budget. Both tool loops read the live
  slot's `n_ctx` via the model client's `contextLimit({ slotId })` (llama → `slots.getSlotContextSize()`) and wind down at 80% (~51K tokens at 64000, ~92K
  at 114688) — see **Context Budget** below. the llama entry's `maxContext` in `.models` is only the fallback when
  slots are unreachable, and must not exceed the real window or the wind-down never fires.
- **`--cache-type-k/v q8_0`** (quantized KV cache) is what fits these windows next to a Q6 27B. It
  requires `--flash-attn on`, so keep that explicit rather than relying on `auto`.
- **Slots, window and VRAM** (measured 2026-11-14, llama.cpp build 11719 `5aeac37a3`, Defiance
  `Q6_K_P` 25.9 GB, CPU-only runs for buffer sizes and GPU runs for VRAM):
  - With the default slot count (auto = 4) the slots **share one KV pool** of `--ctx-size` tokens
    (`kv_unified = true` in the startup log). Every slot reports `n_ctx` = the full size because any
    one slot may use all of it — which is why the old test (one slot took a 56,001-token prompt with
    4 slots live) passed. It never meant 4 × 64K. `--parallel 4 --no-kv-unified` splits instead
    (16,128 per slot at 64000).
    **The default depends on the llama.cpp build** — read `kv_unified` in the startup log: the build
    on the RX 9060 XT machine (2026-12-10, Qwen4-35B-A3B) starts `-np 2` / `-np 3` with
    `kv_unified = 'false'`, i.e. `--ctx-size` split per slot (2 × 65,536, 3 × 43,776), and each
    slot's `n_ctx` is its share. `--kv-unified` asks for the shared pool there. Agents budget on
    the smallest slot window either way (docs/dev/AGENTS_DESIGN.md, "Measured 2026-12-10").
  - What each slot does cost is **~600 MiB of recurrent state** (`llama_memory_recurrent`, 598.5 MiB
    per sequence), independent of the window.
  - KV cache at `q8_0`: 2,125 MiB for 64,000 tokens, 3,808 MiB for 114,688 (plus the MTP draft's
    own KV, 250 / 448 MiB).
  - So: 4 slots × 64K = 29.6 GB for llama-server (30.5 GB on the card with the desktop); 1 slot ×
    112K = 30.0 GB (30.9 GB). Three fewer slots free ~1.8 GiB, the extra 50K of window costs
    ~1.9 GiB. `--ctx-size 114688` with 4 slots dies at load with `CUDA error: out of memory`.
  - **Cache reuse when conversations alternate** (two 3.7K-token conversations, prompt tokens
    re-processed on each return): 1 slot → 4 of 3,701, with or without `id_slot` (llama-server saves
    the idle conversation to its RAM prompt cache, 8 GB limit by default, and restores it); 4 slots
    with `id_slot` named, **as this app does** (`services/models/llama.js`) → 3,701 of 3,701 every time (an
    idle slot is cleared from the shared pool when another slot starts a task, and naming the slot
    appears to prevent the restore); 4 slots, server-picked slot → 4 of 3,701. Not tested with
    conversations big enough to exceed the prompt-cache limit. On the 4-slot layout the app's slot
    pinning is therefore worth revisiting; on one slot it makes no difference.
  - **Four slots with a window each** (for cards with 48 GB or more): `--parallel 4
    --no-kv-unified --ctx-size <4×N>` — the server divides `--ctx-size` by the slot count — or
    `--parallel 4 --kv-unified-per-slot N` with no `--ctx-size`. Each slot then has its own KV and
    the same alternating test with `id_slot` named re-processed 4 of 2,821 tokens: this is the
    layout the app's slot pinning fits. 4 × 114,688 is projected by the server at 44.6 GB with these
    weights (KV 15,232 MiB + draft 1,792 MiB + recurrent 2,394 MiB). Sizing rule: 24.7 GB weights +
    0.6 GB per slot + 37 MB per 1,000 tokens of window per slot + 0.5 GB. README, "Choosing a slot
    layout", presents one slot (recommended) and this layout, and marks the default shared pool as
    not recommended.
  - One slot, one 99,071-token prompt: processed in 52 s. Four slots, two 48K prompts at once
    (97K into a 64K pool): both completed, one after the other.
- **`--spec-default` / `--spec-type draft-mtp`** — MTP speculative decoding, aimed at the tool-loop
  workload that dominates here.
- **Stability:** a tuned variant (`UD-Q6_K_XL`, `--ctx-size 65536`, `-np 1`, `--spec-draft-n-max 3`,
  `--cache-reuse 256`) produced an `NVRM: Xid 8` GPU channel hang under a tool-heavy session
  (2026-08-29 10:31; RC watchdog killed llama-server, no reboot required). `CRASH.md` records an
  earlier `Xid 79` on a different config. Change one flag at a time and watch
  `journalctl -t kernel | grep Xid` (`-k` is the current boot only and showed none of the three Xid 8
  events on record: 2026-08-29, 2026-11-09, 2026-11-16) — or the Llama Dashboard's Stability card.

