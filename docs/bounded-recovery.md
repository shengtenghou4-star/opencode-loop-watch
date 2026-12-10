# Bounded recovery evaluation

The same OpenCode v2.4.6 executable ran each scenario in a fresh workspace with an independent verifier. The three arms were the extracted Loop Watch v0.9.0 Beta package, the expanded Loop Watch plan, and OpenCode Auto Resume 1.2.14 with the short-interval settings documented in the previous comparison. The competitor was loaded on the OpenCode server in every run. [Previous comparison](recovery-match.md) · [OpenCode Auto Resume](https://github.com/Mte90/opencode-auto-resume)

## Scripted fault injection

Each arm ran six scenarios twice with a 40-second budget per trial. Every v0.10 trial used the same 12-second limit per attempt. The scripted provider accepted new steering at the same point for each arm. The profile-specific scenario only became responsive when the command explicitly switched profiles, and the unresponsive scenario ignored all steering. The independent verifier checked the final result and required the work checkpoint to remain present.

| Scenario | Loop Watch v0.10 | Loop Watch v0.9 | Auto Resume |
| --- | ---: | ---: | ---: |
| Premature completion claim | 2 / 2 | 0 / 2 | 0 / 2 |
| Same-profile retry stalls again | 2 / 2 | 0 / 2 | 0 / 2 |
| Silent agent attempt | 2 / 2 | 0 / 2 | 0 / 2 |
| Two-file read loop | 2 / 2 | 2 / 2 | 0 / 2 |
| Healthy task | 2 / 2 | 2 / 2 | 2 / 2 |
| Ignores steering across profiles | 0 / 2 | 0 / 2 | 0 / 2 |
| **Total verified** | **10 / 12** | **4 / 12** | **2 / 12** |

The expanded plan completed six additional trials and made 178 provider requests across the set, compared with 139 for the v0.9 package and 192 for the competitor. These include auxiliary fixture requests. [Machine-readable trial results](../demo/bounded-recovery.json)

```sh
python tests/recovery_match.py /path/to/opencode \
  --plugin-dir /path/to/auto-resume-1.2.14/package \
  --legacy-package-dir /path/to/loop-watch-v0.9/package \
  --tasks premature-done profile-lock silence read-pair healthy unresponsive \
  --systems loop-watch loop-watch-advanced auto-resume-fast --repeat 2 --jobs 4 --budget-ms 40000
```

## Local models with injected faults

All three arms used the same local model and settings within each cohort. The harness injected the initial false completion or repeated failed test using the same scripted events for each arm. After new steering, the model generated the candidate artifact from the fixture files. The healthy control reached the model without fault injection. Each trial had a 50-second deadline.

The model returned a structured sum or replacement file contents. OpenCode performed the actual write and a separate verifier scored the resulting file or ran signed-integer assertions. This setup measures recovery in a controlled fault sequence with local inference.

| Model and quantization | Loop Watch v0.10 | Loop Watch v0.9 | Auto Resume |
| --- | ---: | ---: | ---: |
| Qwen3-1.7B Q4_K_M | **4 / 6** | 2 / 6 | 2 / 6 |
| Qwen3-4B-Instruct-2507 Q4_K_M | 0 / 6 | 0 / 6 | 0 / 6 |

On the 1.7B model, all three arms passed both healthy controls. v0.10 also recovered both false completion trials. The local model left the signed-sum bug unchanged in the 1.7B repair trials. The 4B run produced incorrect artifacts or ran out of time under the tested setup. Each model ran with an identical configuration across its three arms. The two models used different compute configurations. [Trial results](../demo/bounded-recovery-models.json) · [1.7B weights](https://huggingface.co/ggml-org/Qwen3-1.7B-GGUF/blob/daeb8e2d528a760970442092f6bf1e55c3b659eb/Qwen3-1.7B-Q4_K_M.gguf) · [4B weights](https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF/blob/07fb3634a92b16737835c4ee8842d1d8cb388dcc/Qwen3-4B-Instruct-2507-Q4_K_M.gguf) · [llama.cpp b13099](https://github.com/ggml-org/llama.cpp/releases/tag/b13099)

```sh
python tests/local_model_match.py --llama /path/to/llama-server \
  --gguf /path/to/Qwen3-4B-Instruct-2507-Q4_K_M.gguf \
  --device Vulkan1 --context 12288 --slots 1 --gpu-layers 28 -- \
  /path/to/opencode --plugin-dir /path/to/auto-resume-1.2.14/package \
  --legacy-package-dir /path/to/loop-watch-v0.9/package \
  --tasks premature-done test-retry healthy \
  --systems loop-watch loop-watch-advanced auto-resume-fast --repeat 2 --jobs 6 --budget-ms 50000
```

To reproduce the 1.7B CPU run, select its GGUF file and use `--device none --context 8192 --slots 1` with the same trial arguments.
