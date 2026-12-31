# Loop Watch

[Hugging Face · Browser demo](https://huggingface.co/spaces/shengtenghou4/opencode-loop-watch)

Recover a stuck OpenCode task in the terminal you already use. Loop Watch continues the current session with its existing edits, repeated file reads, and the latest failing test output it observed.

## Install for OpenCode v2

Run this once from your project directory.

```sh
npm exec --yes --package="https://github.com/shengtenghou4-star/opencode-loop-watch/releases/download/v0.21.0-beta.1/opencode-loop-watch-0.21.0-beta.1.tgz" -- opencode-loop-watch
```

Reopen OpenCode. When the task gets stuck, enter **`/loop-recover`** or choose **Recover this session** from the command palette.

![A real OpenCode session continues after an interrupted response and fixes a tqdm regression.](demo/tui-recovery.gif)

Both historical tqdm cases passed their checks after recovery. [Validation and reproduction](#real-repository-recovery)

The command uses the active session's recorded messages and workspace diff. It carries available patch excerpts, repeated successful reads, and a bounded excerpt of a failing test. The plugin uses test results already recorded in the session. For a command that runs an independent check automatically, use `loop-watch run` below.

The failed-test excerpt uses up to 1,800 UTF-16 units. If the tail hides the failure, the plugin looks back up to 65,536 units for the last recognized TAP or pytest header and makes room for it above the tail. It can miss other formats. Treat test names and the tail as potentially sensitive.

## Run OpenCode with automatic recovery

From your project, use your configured OpenCode and the test command you already run.

```sh
loop-watch run "Fix the failing date parser test" -- npm test
```

If you have a downloaded npm package, run it directly without a global install.

```sh
npm exec --offline --yes --package="/path/to/opencode-loop-watch-0.21.0-beta.1.tgz" -- loop-watch run "Fix the failing date parser test" -- npm test
```

Loop Watch runs the check before deciding whether to retry. If the check passes, it keeps the result. If the check fails after inactivity or a clean OpenCode exit, it tries once more, continuing the original session when available. A confirmed loop starts a fresh session with guidance about the loop. Each attempt works in the current directory, retaining any changes already on disk.

The default total budget is 10 minutes, with up to one minute reserved for the final check. Use `--model`, `--timeout-ms`, or `--idle-timeout-ms` before `--` to override defaults. The check exits 0 for success, 1 for a failed assertion, and 2 or higher if it cannot complete. Use `--format json` for automation. Progress and test output go to stderr.

## Customize recovery with a plan

Use `recover` to stop a confirmed loop and run a bounded recovery plan. Each attempt uses the same working directory. A separate verifier controls the outcome and runs before a retry, so work that already passes is kept.

Run the [offline demo](examples/recover/plan.json) from an empty scratch directory.

```sh
node /path/to/loop-watch/run-watch.js recover /path/to/loop-watch/examples/recover/plan.json --format json
```

For a real task, set `prompt`, `agent`, the JSONL-enabled `argv`, and the independent `verify` command. Use `{{prompt}}` as one agent argument. `{{suite}}` resolves to the plan directory and `{{workspace}}` resolves to the current working directory. The initial command should start a new headless session. An optional `recoveryArgv` can select a different configuration of the same agent for the retry.

The default plan retries once after a confirmed loop with the original task and guidance tied to the finding. `stopOn` selects the findings that can trigger recovery. Set any of these optional fields to change the plan.

| Field | Behavior |
| --- | --- |
| `retryOnVerificationFailure` | Retry when the independent check rejects the output after a clean agent exit with a valid trace or a live verification stop. |
| `attemptTimeoutMs` | Limit each agent attempt separately and allow recovery if it times out and the check finds incomplete work. |
| `idleTimeoutMs` | Stop an attempt after this long without supported agent activity. Retry if the verifier finds incomplete work. |
| `idleStartupTimeoutMs` | Optionally set a separate window before the first work event. Defaults to `idleTimeoutMs`. |
| `modelProgress` | Accept verified progress counters from a trusted model adapter while an agent is still waiting for a reply. |
| `modelGenerationIdleMs` | Apply a shorter idle window between generated chunks when the adapter reports the generation phase and response completion. |
| `resumeOnVerificationFailure` | Continue the OpenCode session with the independent verifier's feedback after a failed check. |
| `resumeFallbackOnNewFeedback` | Use the final attempt for a same-session correction when a resumed run exits and exposes a new verification failure. |
| `resumeEditFirst` | Ask a compatible adapter to start a resumed run from retained source and verifier observations. |
| `previewResumedEdits` | Run the plan verifier on a temporary workspace copy before a compatible adapter forwards a resumed edit. |
| `revisionReserveMs` | Reserve part of a resumed attempt for one focused edit after an isolated preview fails. |
| `resumeArgv` | Continue an observed OpenCode session after a timeout when independent verification finds unfinished work. |
| `fallbackArgv` | Run one final attempt with a user-selected command after a retry leaves another recovery condition. |
| `verifyReserveMs` | Shorten the agent's deadline to leave time for its independent verifier inside the total budget. |
| `liveVerifyIntervalMs` | Check after completed edit events while the agent is still running. A pass requests a stop and triggers a fresh check after shutdown. |
| `verifierFeedback` | Forward a text hint or structured failures from the verifier on exit 1. The stdout payload is capped at 2 KiB. |

For structured feedback, have the verifier print one JSON object. Use `hint` for brief guidance and `failures` for observations the next attempt can act on.

```json
{
  "hint": "Preserve the exported function.",
  "failures": [{ "check": "Public example", "observed": 3, "expected": 2 }]
}
```

The recovery report keeps counts of reported and repeated failures. Verifier text and values go only to the next agent attempt when feedback is enabled.

`timeoutMs` limits the entire run, including verification and recovery. The verifier exits 0 for accepted output, 1 for incorrect or missing output, and 2 or higher if verification cannot finish. The command exits 0 for verified success, 2 for known failure, 1 for an inconclusive result, or 130 on cancellation.

The expanded plan passed 10 of 12 controlled OpenCode trials. The v0.9 package passed 4 and OpenCode Auto Resume passed 2 on the same cases. See the [expanded comparison and reproduction commands](docs/bounded-recovery.md) and the [v0.9 comparison](docs/recovery-match.md).

The reserved verification window accepted 3 of 3 correct outputs before the deadline when the agent stayed alive. The previous package accepted none before the deadline. See the [verifier evidence and local coding-model trials](docs/verifier-evidence.md).

The optional live check stops work once the output passes and then checks it again after shutdown. In three OpenCode trials where the worker stayed alive after writing the answer, all outputs passed and median time to acceptance fell from 12.70 s to 4.97 s. Use a read-only verifier that can check partial output. Run the [live demo](examples/recover/live-plan.json) with the same command in a fresh scratch directory. See the [timing comparison and reproduction commands](docs/live-verification.md).

Inactivity recovery cut median time to acceptance from 17.08 s to 11.02 s in three controlled silent OpenCode trials and completed all three paced runs. Use separate startup and inactivity windows, and let the verifier check saved output before any retry. Try the [offline inactivity demo](examples/recover/idle-plan.json) or see the [comparison with fixed timeouts and Auto Resume](docs/inactivity-recovery.md).

To retain conversation and tool history across an OpenCode restart, configure [session continuation](docs/session-recovery.md).

When a local model adapter buffers its tool arguments, connect its [model progress events](docs/model-progress.md) so the idle timer can see prompt processing and generation.

## Guard a live run

From a source checkout or the extracted package with Node.js 22 or newer, try the offline demo. The scripted agent repeats the same reads and the guard stops it partway through.

```sh
node run-watch.js guard --agent opencode --stop-on repeated-file-reads -- node examples/guard/scripted-agent.js loop
```

Wrap an existing headless command by putting it after `--`. Use the agent's JSONL output flag.

```sh
loop-watch guard --agent opencode --stop-on repeated-file-reads -- opencode run --format json "your task"
loop-watch guard --agent codex --timeout-ms 600000 -- codex exec --json "your task"
loop-watch guard --agent claude --stop-on repeated-test-failure -- claude -p "your task" --output-format stream-json --verbose
```

By default the guard reports findings on stderr as they happen. Repeat `--stop-on` to stop the launched process tree on any selected finding. Use `--timeout-ms` to set a wall-clock limit. Changes already made by the agent stay in the workspace. Invoke npm shims on Windows through their underlying executable or `node` entry point.

The guard defaults to `--policy conservative`. It requires three consecutive cycles of identical reads across two to eight files, or three consecutive attempts with the same test or launch failure. An intervening tool action can clear that evidence. For the broader repetition rules from v0.7, use `--policy standard`. Pass the same policy when inspecting a trace saved by the guard.

| Exit code | Result |
| --- | --- |
| 2 | The guard stopped the run on a selected finding. |
| 124 | The run exceeded the configured time limit. |
| 130 | The run was canceled. |

Other runs preserve the agent's exit code when available. If the agent exits successfully without sending valid events, the guard exits 1. Reports go to stdout in text, JSON, or standalone HTML. In JSON, `execution.status` and `trigger` distinguish an enforced stop from the agent returning the same exit code. Add `--trace run.jsonl` to save the received bytes to a new local file for replay. The trace may include prompts and tool output.

The [guard report](demo/guard.html) comes from OpenCode v2.4.6 on the same repeated-read fixture as [issue #68563](https://github.com/anomalyco/opencode/issues/68563). At 64K context, the conservative guard reduced completed reads from 18 to 10 and local provider requests from 26 to 15 in this run. On a second task, the standard policy stopped OpenCode while it was still opening new phase files. The conservative policy let it write the expected result. The fixture scripts model responses. OpenCode executes the tool calls and compactions.

Reproduce the OpenCode runs, check that Claude Code stops on the third identical test failure, or check a clean Codex run with scripted providers.

```sh
python tests/smoke_guard.py /path/to/opencode
python tests/smoke_claude.py /path/to/claude --guard
python tests/smoke_codex.py /path/to/codex --guard
```

## Measure false stops

Run both policies against the same labeled traces, without running an agent or calling a model API.

```sh
node run-watch.js evaluate examples/evaluate/manifest.json
node run-watch.js evaluate examples/evaluate/manifest.json --format html > replay.html
```

The [replay report](demo/replay.html) covers 26 traces across OpenCode, Claude Code, and Codex. Six are redacted recordings of actual CLI executions using scripted providers, and 20 are synthetic edge cases.

| Replay result | Standard | Conservative |
| --- | ---: | ---: |
| Loops caught | 12 of 12 | 10 of 12 |
| Healthy runs stopped | 7 of 14 | 1 of 14 |

The conservative policy missed a nine-file cycle and a repeated test failure interleaved with a lookup. Both policies stopped one trace that went on to make a legitimate edit after three identical read cycles. These counts describe the bundled cases.

To measure your own workflow, copy the [manifest](examples/evaluate/manifest.json) and label each completed trace as `loop` or `healthy`. Set `stopOn` to the findings your live policy would enforce. The report identifies the first matching line under each policy.

## Run a benchmark

![OpenCode benchmark with two tasks and four paired trials. The baseline passes two checks and the candidate passes four.](demo/benchmark.png)

The [OpenCode benchmark report](demo/benchmark.html) compares 64K and 96K context on OpenCode v2.4.6. Both settings repair a signed-sum function in both trials. The 64K runs for the other task each make nine reads across three compactions and leave the required output missing. Both 96K runs read each of the three files once and write the expected output. A local scripted provider supplies model responses and token counts. OpenCode executes the tools, and separate commands verify both tasks.

With Node.js 22 or newer, run the bundled example from a source checkout or the extracted package. The demo runs without model credentials or network access.

```sh
node run-watch.js bench examples/bench/suite.json --fail-on-regression
node run-watch.js bench examples/bench/suite.json --format html > benchmark.html
```

Copy the [example suite](examples/bench/suite.json) to set up your own benchmark. Each attempt starts from a fresh copy of the task's fixture. The runner alternates variant order between repeats. Each command runs from the copied workspace with the current user's permissions and the agent's configured sandbox.

| Suite field | Purpose |
| --- | --- |
| `variants.baseline`, `variants.candidate` | Display `label`, `agent` (`codex`, `opencode`, or `claude`), executable `argv`, and optional `env` overrides. Send official JSONL events to stdout. |
| `tasks[]` | Unique `id`, starting `fixture` directory relative to the suite, task `prompt`, and `verify` command as an argv array. Put the verifier beside the suite and have it check the copied workspace. |
| `repeat`, `timeoutMs`, `verifyTimeoutMs` | Runs per variant and task, agent timeout, and verifier timeout. Defaults are 1, 10 minutes, and 1 minute. |

In argv entries, use `{{suite}}` for the suite directory, `{{workspace}}` for the copied fixture, and `{{prompt}}` for the task prompt. Each populated entry stays one argument. The runner invokes executables directly. On Windows, call `node script.js` explicitly for CLIs installed as npm shims.

A verifier exits 0 to pass, 1 to report incorrect output, or 2 or higher if it cannot evaluate the result. With `--fail-on-regression`, Loop Watch exits 2 if any paired check goes from pass to fail. If there are only inconclusive or non-regressing pairs and at least one is inconclusive, it exits 1. A missing JSONL stream or a verifier that cannot run can make a pair inconclusive. Pass rates, individual verdicts, process timing, and trace findings are available in text, JSON, and standalone HTML. Use `--artifacts ./benchmark-logs` to keep raw agent and verifier logs for replay. Raw logs may contain prompts and tool output.

Reproduce the OpenCode benchmark report using the OpenCode v2.4.6 executable and Python.

```sh
python tests/smoke_bench.py /path/to/opencode
```

## Compare two runs

From this checkout, compare two runs of the same task after changing a prompt, model, or context setting. The report shows changes in recorded reads, failures, token usage, and the original trace lines for findings. It can also show the result of a separate test or acceptance check.

```sh
node run-watch.js compare --agent opencode before.jsonl after.jsonl --format html > comparison.html
node run-watch.js compare before.json after.json --baseline-check passed --candidate-check failed --fail-on-regression
```

Use `--agent` for two raw traces from the same agent, or omit it for two saved Loop Watch JSON reports. Use `--note` to record which setting changed. Comparisons between different agents show the recorded counts and omit numeric deltas.

With `--fail-on-regression`, the command exits 2 if a finding count increases for the same agent, an ended run becomes a failed run, or an external check goes from passed to failed. It exits 1 on invalid input. Agent-reported end states and external checks are shown separately.

![Comparison of two OpenCode runs. Reads drop from nine to three and the external check passes.](demo/comparison.png)

The [comparison example](demo/comparison.html) uses the same OpenCode task at 64K and 96K context. The fixture scripts model responses and token counts. Its external check verifies the output file on disk.

## Run diagnostics

Download [v0.13.0 Beta](https://github.com/shengtenghou4-star/opencode-loop-watch/releases/tag/v0.13.0-beta.1) to run diagnostics, live supervision, and verified recovery for Codex, OpenCode, and Claude Code. See an [example run report](demo/run-report.html) from an OpenCode headless session with a scripted provider.

```sh
npm exec --offline --yes --package="/path/to/opencode-loop-watch-0.13.0-beta.1.tgz" -- loop-watch --agent opencode run.jsonl
```

From a source checkout, stream official JSONL events to Loop Watch. Warnings appear while the agent runs. The report gives each finding's source line for replay.

```sh
codex exec --json "your task" | node /path/to/loop-watch/run-watch.js --agent codex
opencode run --format json "your task" | node /path/to/loop-watch/run-watch.js --agent opencode
claude -p "your task" --output-format stream-json --verbose | node /path/to/loop-watch/run-watch.js --agent claude
```

Inspect a saved UTF-8 trace and save a standalone report with no network dependencies.

```sh
node run-watch.js --agent opencode --format html run.jsonl > report.html
node run-watch.js --agent opencode --format json --fail-on-warning run.jsonl
```

`--fail-on-warning` sets exit code 2 after the report if a pattern is detected. Reports omit prompts, file paths, command arguments, and tool output. OpenCode token counts cover emitted steps, which exclude some auxiliary model work.

| Finding | Evidence |
| --- | --- |
| Repeated file reads | At least two files returned unchanged content three times since the last observed edit. |
| Repeated test failures | A supported test command returned the same failure three times. Node test duration lines are ignored. |
| Repeated launch failures | Codex reported three attempts at the same command with a failed status and no process exit code. |

The watcher uses the [Codex exec JSONL stream](https://learn.chatgpt.com/docs/non-interactive-mode), [OpenCode CLI output](https://opencode.ai/docs/cli/commands/), and [Claude Code stream-json output](https://code.claude.com/docs/en/headless). Claude Code diagnostics cover root-session tool activity. Token usage comes from result events. The [Claude Code example report](demo/claude-report.html) uses a real CLI trace with a scripted local provider.

## OpenCode terminal plugin

Open OpenCode as usual after installing the plugin. In a stalled session, use `/loop-recover`. Loop Watch stops the current turn, waits for OpenCode to settle, and submits a continuation to the same session. The existing conversation, selected model, workspace, and permission rules carry over. The command also works after you stop a turn yourself.

The terminal plugin reads live OpenCode events. It warns when at least two files appear in three consecutive automatic compaction cycles without an observed file change. The warning is tied to the session and appears once per execution. OpenCode's desktop notification settings also apply when the terminal is unfocused.

![OpenCode warns in the 64K run while the 96K control writes the result.](demo/loop-watch.gif)

## Install

Tested with the OpenCode **2.4.6 terminal UI** on Windows. Run one of these commands from the project where you want Loop Watch. This creates a project-local installation under `.opencode/plugins/opencode-loop-watch/`. Reopen OpenCode and run `/plugins` to check that `loop-watch` is active.

### Downloaded package

The v0.21 Beta package also supports offline installation after download.

```sh
npm exec --offline --yes --package="/path/to/opencode-loop-watch-0.21.0-beta.1.tgz" -- opencode-loop-watch
```

### Source checkout

```sh
node "/path/to/opencode-loop-watch/install.js"
```

To install into a different project, append `--project "/path/to/project"`. Repeating an unchanged install is safe. To replace a previous build or local customization, move the installed plugin folder outside `.opencode/plugins` before reinstalling.

## What triggers a warning

- Signals come from completed automatic compactions and successful text-file reads. The plugin recognizes OpenCode's built-in `read` and simple literal shell reads such as `cat src/app.ts` and `Get-Content -LiteralPath 'src/app.ts'`. Explicit paginated reads, directory listings, pipes and shell expressions do not count.
- A successful file edit, a file change reported by OpenCode, or a manual compaction clears the streak. Each session has its own streak.
- Detection runs locally in memory. A warning suggests `/loop-recover`, and invoking the command starts the recovery.

## Reproduce the demo

The demo uses the real OpenCode terminal, a scripted local model, and test files. It extends the reproduction for [OpenCode issue #68563](https://github.com/anomalyco/opencode/issues/68563). The model responses and reported token counts are scripted. OpenCode performs the actual reads, compactions, and writes.

| Context window | Successful reads | Completed compactions | Output verified | TUI warning |
| --- | ---: | ---: | --- | --- |
| 65,536 | 9 | 3 | No | Yes |
| 98,304 | 3 | 0 | Yes | No |

Run the detector and installer tests with Node.js, with no npm dependencies to install.

```sh
node --test
```

The Windows smoke test installs the plugin in a disposable project and checks the rendered alert and output file with built-in reads, shell reads, and a mix of both. It needs Python, `pywinpty`, `pyte`, PowerShell 7, and an OpenCode v2 executable.

```powershell
python -m pip install pywinpty pyte
python .\tests\smoke_windows.py C:\path\to\opencode.exe
```

Use `--package-dir` with the extracted npm package to test the release files. Use `--modes builtin shell` to select a subset of the smoke test. Use `--recovery` to test `/loop-recover` after a read loop and after a silent reply. Both cases verify the session ID and the resulting file.

### Real repository recovery

The recording above uses OpenCode 2.4.6 on Windows and the upstream `deepseek-flash` model. The test starts from historical tqdm revisions. After the model has saved a test edit, observed a failing test, and read the target twice, the harness holds one model response open to reproduce a stall. It then types `/loop-recover` in the same terminal. Both runs kept the original session and prior edit, passed the project regression test, and passed an independent check against the repaired workspace.

| Historical case | Repeated source file | Result |
| --- | --- | --- |
| [`tenumerate` start offset](https://github.com/tqdm/tqdm/commit/c0dcf39b046d1b4ff6de14ac99ad9a1b10487512) | `tqdm/contrib/__init__.py` | Passed after recovery |
| [Monitor shutdown #527](https://github.com/tqdm/tqdm/issues/527) | `tqdm/_monitor.py` | Passed after recovery |

To reproduce, set `DEEPSEEK_API_KEY` and provide a local tqdm clone at `<repo-cache>/real-tqdm`. Use the Python dependencies from the Windows smoke test above.

```powershell
python tests/smoke_tui_repair.py --opencode C:\path\to\opencode.exe --package-dir . --repos C:\path\to\repo-cache --output results/tui-repair
```

The headless OpenCode and Claude Code tests cover positive findings and clean controls. The Codex smoke test checks a clean CLI stream through a loopback provider. Adapter tests cover streamed tool results and launch failures.

```powershell
python .\tests\smoke_opencode_runs.py C:\path\to\opencode.exe
python .\tests\smoke_codex.py C:\path\to\codex.exe
python .\tests\smoke_claude.py C:\path\to\claude.exe
```

[MIT License](LICENSE)
