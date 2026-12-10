# Nine-case retest with model progress

This run repeats the [six ordinary repair cases and three historical hangs](opencode-recovery-retest.md). Both arms use Qwen3.5-9B Q4_K_M, OpenCode 2.4.6, the same source revisions and task prompts, and 145 seconds per run with eight seconds reserved for verification. Auto Resume 1.2.14 uses the same faster profile as the previous comparison. The independent checks stay outside the agent workspaces. All nine checks fail on the pinned buggy revisions and pass on the corresponding upstream fixes.

The shared line-edit adapter still delivers whole tool calls to OpenCode. It now consumes the model stream instead of waiting for a non-streaming response. The model backend and sampling settings are the same for both arms. Actual advances in prompt processing and generated content are made available as [progress counters](model-progress.md). Loop Watch opts into those counters when applying its existing 34-second idle window. The overall task deadline is independent of this signal. This feature requires a trusted adapter that can report progress. The local llama.cpp adapter supplies it in this run.

The three hang cases use the same controlled interruption after an inspection. The harness delivers one real content fragment and then holds the stream open for up to 75 seconds. The original project bug in each case is also reproduced independently on its starting revision. Completion means that the final workspace passes the external verifier. Each case is run once per arm.

The packaged CLI passed a slow-generation smoke test with seven advancing counters. It completed verification after the elapsed time exceeded the idle window. In the second smoke test, the writer repeatedly emitted the same count. That attempt hit the idle limit, retried, and verified successfully.

## Results

| Repairs accepted by the external verifier | Loop Watch v0.15 Beta | Auto Resume 1.2.14 |
| --- | ---: | ---: |
| Six historical bugs without injected stalls | 3 / 6 | 4 / 6 |
| Three historical hangs with a controlled model-stream stall | 0 / 3 | 0 / 3 |
| Total | 3 / 9 | 4 / 9 |

Loop Watch's initial idle stops in the six ordinary tasks fell from four in v0.14 to zero. Its accepted repairs went from one to three. Both arms passed PySnooper case 3 and tqdm cases 4 and 5. In those three shared successes, Loop Watch was 13.94 to 23.19 seconds faster end to end, with a median difference of 22.79 seconds. Auto Resume alone passed tqdm case 1.

In the three interrupted trials, Loop Watch stopped the worker 34.215 to 34.285 seconds after the last recognized activity and continued the same OpenCode session each time. The monitor case received a source edit and still timed out in the independent reproduction. Neither arm passed any of the three interrupted cases. [Per-trial records](../demo/model-progress-retest.json)

## Reproduce

Use the [previous nine-case command](opencode-recovery-retest.md#reproduce) from this checkout with one additional flag, `--model-progress`. Use a fresh output directory and the same model weights.
