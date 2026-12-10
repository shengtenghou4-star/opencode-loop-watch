# Verifier evidence and deadlines

All trials used the OpenCode v2.4.6 executable and independent checks of the files written by OpenCode. The baseline used the extracted v0.10 package. The v0.11 arm used the same recovery plan with a four-second verification reserve and read the same verifier's structured observations.

## Acceptance before a deadline

The scripted provider wrote the correct result and the worker remained alive afterward. Each run had a 16-second deadline. Both versions produced correct files in all three trials. v0.11 interrupted the worker with time left for verification, while v0.10 exhausted its budget and returned an inconclusive result.

| Result | v0.11 | v0.10 |
| --- | ---: | ---: |
| Correct artifact checked after the run | 3 / 3 | 3 / 3 |
| Verified successful before the deadline | **3 / 3** | 0 / 3 |

## Coding-model trials

The fixtures injected a repeated failed test into real OpenCode sessions. After recovery started, Qwen2.5-Coder-3B-Instruct Q4_K_M generated the candidate file. Each arm used the same model, prompt, recovery command, and deadline for the case. The independent verifier sends only a public probe's observed and expected behavior. Acceptance tests use separate inputs. v0.10 reads the verifier's generic hint and v0.11 also reads its structured observations. [Pinned model](https://huggingface.co/Qwen/Qwen2.5-Coder-3B-Instruct-GGUF/blob/f74adce6aa16316c625447af059dbebe4983757c/qwen2.5-coder-3b-instruct-q4_k_m.gguf) · [llama.cpp b13099](https://github.com/ggml-org/llama.cpp/releases/tag/b13099)

| Cases | v0.11 | v0.10 | Auto Resume 1.2.14 |
| --- | ---: | ---: | ---: |
| Status-label contract with a public probe | **2 / 2** | 0 / 2 | — |
| Signed sum, present-value count, and numeric sort | 1 / 6 | 1 / 6 | 0 / 6 |

Both versions passed one signed-sum trial using the coding model. The value-counting and sorting trials all failed. With Qwen3-1.7B Q4_K_M, both versions failed both signed-sum trials. In the status-label case, v0.11 carried the public probe into its retry and passed the separate acceptance cases. An integration can also encode the same facts into the older free-text hint. [Machine-readable results](../demo/verifier-evidence.json) · [Pinned 1.7B model](https://huggingface.co/ggml-org/Qwen3-1.7B-GGUF/blob/daeb8e2d528a760970442092f6bf1e55c3b659eb/Qwen3-1.7B-Q4_K_M.gguf)

## Reproduce

Extract the v0.10 package and use it as the baseline.

```sh
python tests/recovery_match.py /path/to/opencode \
  --legacy-package-dir /path/to/v0.10/package --tasks late-proof \
  --systems loop-watch-v010 loop-watch-evidence --repeat 3 --jobs 2 --budget-ms 16000
```

Use the pinned model for the public-probe case.

```sh
python tests/local_model_match.py --llama /path/to/llama-server \
  --gguf /path/to/qwen2.5-coder-3b-instruct-q4_k_m.gguf --context 8192 --slots 1 -- \
  /path/to/opencode --legacy-package-dir /path/to/v0.10/package --tasks test-label \
  --systems loop-watch-v010 loop-watch-evidence --repeat 2 --jobs 2 --budget-ms 55000
```

For the three-task comparison, pass the extracted Auto Resume 1.2.14 package with `--plugin-dir`. Use `--tasks test-retry test-count test-sort --systems loop-watch-v010 loop-watch-evidence auto-resume-fast --jobs 5`. The recorded run also passed `--device Vulkan1 --gpu-layers 999` to the local model launcher.
