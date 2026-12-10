# Repairing historical bugs in tqdm and PySnooper

The cases come from BugsInPy. They cover six public fixes in two projects. Each trial starts with a new full source snapshot of the first parent of the upstream fix. This matters for PySnooper case 2 because the fix's immediate parent already implements the multiple-rule form of `custom_repr`. The model receives the same short bug description and source file hint in both arms. The upstream fix and acceptance checks stay outside the agent workspace. [BugsInPy](https://github.com/soarsmu/BugsInPy)

Before any trial, each independent check must fail on the starting snapshot and pass with the upstream fix. The checks use Python's standard library to evaluate the behavior covered by the upstream tests plus neighboring cases. They check the resulting workspace after the agent exits. A model's claim of completion does not affect the score. The comparison uses focused regression tests across a small historical sample.

| Case | Behavior | Upstream fix |
| --- | --- | --- |
| tqdm-1 | Start index for `tenumerate` | [tqdm commit](https://github.com/tqdm/tqdm/commit/c0dcf39b046d1b4ff6de14ac99ad9a1b10487512) |
| tqdm-3 | Truth testing progress bars that wrap a generator | [tqdm commit](https://github.com/tqdm/tqdm/commit/73962a47026dd980ac0758820efc9c41cbf938e0) |
| tqdm-4 | Numeric scaling with an unknown total | [tqdm commit](https://github.com/tqdm/tqdm/commit/964dee631d0ed30e2f799b42fc58ba5e73795a08) |
| tqdm-5 | Truth testing a disabled progress bar | [tqdm commit](https://github.com/tqdm/tqdm/commit/4f340697af69b71850aad496387c9c5aa1904136) |
| pysnooper-2 | Passing a single custom representation rule | [PySnooper commit](https://github.com/cool-RR/PySnooper/commit/814abc34a098c1b98cb327105ac396f985d2413e) |
| pysnooper-3 | Appending trace output to a file path | [PySnooper commit](https://github.com/cool-RR/PySnooper/commit/15555ed760000b049aff8fecc79d29339c1224c3) |

Both arms run OpenCode v2.4.6 with the same task prompt, model settings and workspace read and edit permissions. No stall or loop is injected. The local cohort uses Qwen3-4B-Instruct-2507 Q4_K_M and a short excerpt from the buggy file. The local adapter constrains the model's next action to JSON, resolves its file paths, and sends its chosen tool name and arguments to OpenCode. OpenCode executes the actual edits.

A separate DeepSeek Flash run used the same six tasks without source excerpts. Both arms passed all three cases they completed before the API returned a balance error. Those paired outcomes stay separate from the local cohort. The initial Qwen tool-call pilot and the unsuccessful Ark inference attempts are outside the scoring sample. [DeepSeek API](https://api-docs.deepseek.com/)

Each arm gets 105 seconds with four seconds reserved for verification. Loop Watch uses its v0.13.0 Beta 1 GitHub archive with optional inactivity recovery, live checks and a verifier-triggered retry. The Auto Resume 1.2.14 arm uses the shorter timeout profile from the recovery harness. The surrounding launcher enforces the hard deadline in that arm with pattern-based stopping disabled.

## Results

| Paired runs | Loop Watch v0.13 | Auto Resume 1.2.14 |
| --- | ---: | ---: |
| Qwen3-4B with structured tool actions and source excerpts, all six cases | 0 / 6 | 0 / 6 |
| DeepSeek Flash with native tool calls, three completed pairs | 3 / 3 | 3 / 3 |

All 12 local trials issued model-selected tool calls, and OpenCode recorded zero completed file changes in that cohort. Both arms passed the three cloud pairs for `tqdm-1`, `tqdm-3`, and `tqdm-4`. The other three cloud pairs were excluded because of the API balance error. The completion rates tied within each model setup. [Per-trial records and archive hashes](../demo/real-bug-match.json)

## Reproduce

Use Python 3.12 or newer, Node.js 22 or newer, the pinned OpenCode executable and llama.cpp b13099. Extract the Loop Watch v0.13.0 Beta 1 and Auto Resume 1.2.14 archives ahead of the run. [Loop Watch release](https://github.com/shengtenghou4-star/opencode-loop-watch/releases/tag/v0.13.0-beta.1)

```sh
git clone --filter=blob:none --no-checkout https://github.com/tqdm/tqdm.git results/real-tqdm
git clone --filter=blob:none --no-checkout https://github.com/cool-RR/PySnooper.git results/real-pysnooper
python tests/real_bug_match.py --repos results --opencode /path/to/opencode \
  --package /path/to/loop-watch/package --plugin /path/to/auto-resume/package \
  --llama /path/to/llama-server --gguf /path/to/Qwen3-4B-Instruct-2507-Q4_K_M.gguf \
  --output results/real-v013-local-paired --local-tool-json --source-hints --hash-model
```
