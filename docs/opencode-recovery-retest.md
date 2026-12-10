# OpenCode recovery retest

The first cohort repeats the six tqdm and PySnooper bugs from the [original comparison](real-bug-match.md) with a new model and tool adapter. The second cohort adds three historically confirmed tqdm hangs. Both arms run OpenCode 2.4.6 with the same model, bug prompt, source excerpt, workspace permissions and elapsed-time budget. The verifier stays outside the editable workspace. Every check fails on the starting snapshot and passes on the upstream fix.

| Added case | Historical failure | Upstream record |
| --- | --- | --- |
| `tqdm-lock-469` | Acquiring the same default write lock twice on its owner thread deadlocks | [Issue 469](https://github.com/tqdm/tqdm/issues/469) |
| `tqdm-monitor-527` | A stopped monitor can remain asleep for its polling interval while the caller waits for it | [Monitor termination fix](https://github.com/tqdm/tqdm/commit/4d90744a6b1a503ca23a4416b2ed9509dbcc8068) |
| `tqdm-exit-1751` | The atexit handler joins a monitor blocked on a write lock | [PR 1751](https://github.com/tqdm/tqdm/pull/1751) |

The acceptance checks bound the historical reproductions in child Python processes. A deadline reached inside the reproduction is a known failure of the check. The new cases also request one controlled interruption of a live model response after a real inspection tool runs. The provider returns a genuine opening fragment and holds the stream open, with ordinary model responses available afterward. The six previous tasks run without an injected interruption.

The local model selects tool names and arguments through a JSON schema. Both arms use the same line-edit adapter. It converts the model's chosen replacement range to the exact original text expected by OpenCode, which executes the edit in its own workspace. The adapter supplies no patch content or upstream fix. MiniMax M3.1 Flash passed the two-case tool-call pilot. The API then rejected further requests with a quota error, so its incomplete cohort is separate.

Loop Watch v0.14 Beta enables [session continuation](session-recovery.md), live verification and a verification-triggered retry. Auto Resume 1.2.14 uses the faster timeout settings in the comparison harness. The external guard applies a hard process deadline without pattern-based stopping for Auto Resume. The harness scores both arms using the final independent check.

## Results

| Paired cohort | Loop Watch v0.14 | Auto Resume 1.2.14 |
| --- | ---: | ---: |
| Six historical bugs with ordinary model responses | 1 / 6 | 3 / 6 |
| Three historical hangs with one controlled model-stream interruption each | 0 / 3 | 0 / 3 |

Both arms fixed PySnooper case 3. Auto Resume also passed tqdm cases 1 and 4. Four initial Loop Watch attempts in the ordinary cohort hit the 34-second idle window. The local tool adapter buffers ordinary model responses until an action is complete, so time spent generating an action can count as idle time in this setup.

Loop Watch continued the original session in all three interrupted trials. It made a source change in the monitor termination case, and the independent reproduction still timed out. After the first comparison was interrupted, all three stall pairs were rerun together with the same settings. The ordinary results were retained. [Per-trial records](../demo/opencode-recovery-retest.json)

## Reproduce

Use the project snapshots and dependencies in the [original harness instructions](real-bug-match.md), with the local Qwen3.5-9B Q4_K_M model and this checkout's Loop Watch CLI. The run uses two parallel slots, 12,288 context tokens across those slots, and a 145-second budget with eight seconds reserved for verification. On the test machine, Vulkan splits inference across an RTX 3050 and an integrated AMD GPU. Choose the appropriate llama.cpp device options for your machine. [Pinned model file](https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/blob/3885219b6810/Qwen3.5-9B-Q4_K_M.gguf)

```sh
python tests/real_bug_match.py --repos results --opencode /path/to/opencode \
  --package . --plugin /path/to/auto-resume/package \
  --llama /path/to/llama-server --gguf /path/to/Qwen3.5-9B-Q4_K_M.gguf \
  --device Vulkan1,Vulkan0 --tensor-split 48,52 --context 12288 --jobs 2 \
  --local-tool-json --line-edits --source-hints --resume-session --stall-hang-cases \
  --budget-ms 145000 --idle-ms 34000 --reserve-ms 8000 --hash-model \
  --cases pysnooper-3 tqdm-1 tqdm-3 tqdm-4 tqdm-5 pysnooper-2 \
          tqdm-lock-469 tqdm-monitor-527 tqdm-exit-1751 \
  --output results/recovery-retest
```
