# Live verification

Set `liveVerifyIntervalMs` to a positive number of milliseconds in a recovery plan. Loop Watch groups completed edit events over that interval, then runs the plan's verifier with the agent still running. At most one live check runs at a time. An edit during that check queues another check after the interval. Writes that the agent records only as shell commands are picked up by the final check.

Use a read-only verifier that returns exit 1 for missing or incorrect output and can run repeatedly against files that may still be changing. Live checks use the attempt's time budget and discard output. `verifyReserveMs` leaves time for a fresh check after exit.

A live pass requests a stop. The recovery command waits for the managed process to exit and runs the verifier again. If the result changed, the final check records the failure. Plans with `retryOnVerificationFailure` can use their existing retry and fallback for that failure. A natural agent exit cancels any live check before the final check runs.

The JSON report adds `liveVerification.checks` and `liveVerification.stoppedOnPass` to each attempt with this option enabled. The attempt's `check.verdict` records the post-exit verdict. Run the [offline live demo](../examples/recover/live-plan.json) in an empty working directory.

## OpenCode comparison

Both arms use OpenCode v2.4.6 and the same independent verifier. The baseline uses the extracted v0.11 package. Both arms reserve four seconds for verification. v0.12 enables a 300 ms live-check interval. Each case starts in a separate workspace.

| Scripted OpenCode scenario | Verified v0.11 | Verified v0.12 | Median v0.11 | Median v0.12 |
| --- | ---: | ---: | ---: | ---: |
| Agent stays alive after saving the answer | 3 / 3 | 3 / 3 | 12.70 s | 4.97 s |
| Agent reads more files after saving the answer | 3 / 3 | 3 / 3 | 10.57 s | 4.92 s |
| Agent exits normally | 3 / 3 | 3 / 3 | 4.16 s | 4.17 s |

The metric starts when the recovery command launches its first attempt and ends after final verification. In the follow-up read case, requests after the answer was written fell from 13 to 2 in each scripted trial.

With Qwen3-1.7B generating the answer, both arms verified 3 of 3 follow-up read trials. Median time fell from 9.83 s to 3.77 s, and OpenCode requests after the answer was written fell from 13 to 2 in each trial. Each arm made one local-model inference per trial. The remaining OpenCode requests in this case were scripted. [Per-trial results](../demo/live-verification.json)

## Reproduce

From a source checkout, point the harness at the extracted v0.11 package. The scripted provider makes the same OpenCode tool calls in both arms. The `late-proof` worker stays alive after writing the answer. The `post-success` provider schedules 12 reads of distinct files after the answer is written. The `healthy` run exits normally.

```sh
python tests/recovery_match.py /path/to/opencode \
  --legacy-package-dir /path/to/v0.11/package \
  --systems loop-watch-v011 loop-watch-live --tasks late-proof post-success healthy \
  --repeat 3 --budget-ms 16000 --output results/live-scripted-match
```

For model-generated results, use the pinned Qwen3-1.7B Q4_K_M weights with llama.cpp b13099. The model generates the answer and OpenCode writes it. The benchmark provider supplies the controlled sequence of follow-up reads. [Pinned weights](https://huggingface.co/ggml-org/Qwen3-1.7B-GGUF/blob/daeb8e2d528a760970442092f6bf1e55c3b659eb/Qwen3-1.7B-Q4_K_M.gguf) · [llama.cpp b13099](https://github.com/ggml-org/llama.cpp/releases/tag/b13099)

```sh
python tests/local_model_match.py --llama /path/to/llama-server \
  --gguf /path/to/Qwen3-1.7B-Q4_K_M.gguf --context 8192 --slots 1 -- \
  /path/to/opencode --legacy-package-dir /path/to/v0.11/package \
  --systems loop-watch-v011 loop-watch-live --tasks post-success \
  --repeat 3 --budget-ms 25000 --output results/live-model-match
```
