# Inactivity recovery

Set `idleTimeoutMs` in a recovery plan to bound the gap between visible work events. Set `idleStartupTimeoutMs` to allow a different amount of time for the first work event. Both values are positive milliseconds. The startup window defaults to the idle window. Each new attempt gets its own startup window.

Tool results and supported model output refresh the idle timer. Loop Watch uses completed OpenCode tool events and text or reasoning output, Codex item completions and output updates, and Claude Code assistant output, tool results and nonempty streaming deltas. Launch messages, protocol heartbeats and unstructured stdout or stderr leave the timer alone. Set the window to accommodate expected silent work such as a long command or a model that buffers its response. [Claude streaming event structure](https://platform.claude.com/docs/en/build-with-claude/streaming)

An idle stop ends the managed process. The verifier checks the files it left behind. A pass accepts the workspace, and a known failure allows the existing bounded retry and fallback. If the check cannot finish, the outcome is inconclusive. `attemptTimeoutMs`, `timeoutMs`, and `verifyReserveMs` still apply when work events continue.

The attempt's JSON `execution.status` is `idle-timed-out` when the idle timer stops it. With the timer enabled, `execution.inactivity.events` counts observed work events and `lastActivityMs` records the last event's elapsed milliseconds, or `null` before the first. An idle-triggered retry records cause `idle-timeout`. Run the [offline demo](../examples/recover/idle-plan.json) from an empty directory.

## OpenCode comparison

All plans use the same task prompt, workspace seed, independent verifier and four-second verification reserve. The silent scenario completes a checkpoint, then the provider holds its reply. A retry can reuse the checkpoint and finish. The paced scenario reads five distinct files with a one-second delay per read. A restart repeats those reads. The fixed-limit baselines run the extracted v0.12 package.

| Plan | Silent tasks verified | Silent median to acceptance | Paced tasks verified | Paced median to acceptance |
| --- | ---: | ---: | ---: | ---: |
| v0.12 with a 12 s attempt limit | 3 / 3 | 17.08 s | 3 / 3 | 10.20 s |
| v0.12 with a 5.5 s attempt limit | 3 / 3 | 10.70 s | 0 / 3 | — |
| v0.13 with a 3 s idle window | 3 / 3 | 11.02 s | 3 / 3 | 10.11 s |

These scripted trials used OpenCode v2.4.6 and a 21-second total budget. The v0.13 plan also has a 6.5-second startup window and the same 12-second attempt limit as the first v0.12 plan. It stopped each silent worker after the checkpoint and finished all paced runs in one attempt.

With Qwen3-1.7B generating the answers, each system got two silent trials and two paced trials under a 24-second budget. The Auto Resume arm used its shorter timeout settings from the harness.

| Plan | Silent tasks verified | Silent median to acceptance | Paced tasks verified |
| --- | ---: | ---: | ---: |
| v0.12 with a 12 s attempt limit | 2 / 2 | 18.80 s | 2 / 2 |
| v0.13 with a 3 s idle window | 2 / 2 | 12.74 s | 2 / 2 |
| OpenCode Auto Resume 1.2.14 | 0 / 2 | — | 2 / 2 |

Both Auto Resume runs reached the end of the silent trial without starting answer generation. [Per-trial records and baseline archive hash](../demo/inactivity-recovery.json)

## Reproduce

```sh
python tests/recovery_match.py /path/to/opencode \
  --legacy-package-dir /path/to/v0.12/package \
  --systems loop-watch-v012 loop-watch-v012-fast loop-watch-idle \
  --tasks silence paced --budget-ms 21000 --repeat 3 --jobs 2 \
  --output results/idle-scripted-match
```

For model-generated answers and the Auto Resume arm, use Qwen3-1.7B Q4_K_M with llama.cpp b13099 and the extracted `opencode-auto-resume@1.2.14` package. The provider controls the silent interval and the paced reads, and the model generates the answer that OpenCode writes.

```sh
python tests/local_model_match.py --llama /path/to/llama-server \
  --gguf /path/to/Qwen3-1.7B-Q4_K_M.gguf --context 8192 --slots 1 -- \
  /path/to/opencode --legacy-package-dir /path/to/v0.12/package \
  --plugin-dir /path/to/auto-resume/package \
  --systems loop-watch-v012 loop-watch-idle auto-resume-fast \
  --tasks silence paced --budget-ms 24000 --repeat 2 --jobs 2 \
  --output results/idle-model-match
```
