# Loop Watch

See where a coding agent loses progress. Loop Watch watches Codex, OpenCode, and Claude Code command-line runs and exports a shareable report. The OpenCode terminal plugin also warns when repeated reads span automatic context compactions.

![A Loop Watch report shows two files read three times and the same test failure repeated three times.](demo/run-report.png)

This [example report](demo/run-report.html) came from a real OpenCode headless session driven by a scripted model provider.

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

The [v0.3.0 Beta release](https://github.com/shengtenghou4-star/opencode-loop-watch/releases/tag/v0.3.0-beta.1) supports Codex and OpenCode diagnostics. Use the current source checkout for Claude Code and run comparisons.

```sh
npm exec --offline --yes --package="/path/to/opencode-loop-watch-0.3.0-beta.1.tgz" -- loop-watch --agent opencode run.jsonl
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

The terminal plugin reads live OpenCode events. It warns when at least two files appear in three consecutive automatic compaction cycles without an observed file change. The warning is tied to the session and appears once per execution. OpenCode's desktop notification settings also apply when the terminal is unfocused.

![OpenCode warns in the 64K run while the 96K control writes the result.](demo/loop-watch.gif)

## Install

Tested with the OpenCode **2.4.6 terminal UI** on Windows. Run one of these commands from the project where you want Loop Watch. This creates a project-local installation under `.opencode/plugins/opencode-loop-watch/`. Reopen OpenCode and run `/plugins` to check that `loop-watch` is active.

### Downloaded package

Use the same v0.3.0 Beta package to install the OpenCode terminal plugin.

```sh
npm exec --offline --yes --package="/path/to/opencode-loop-watch-0.3.0-beta.1.tgz" -- opencode-loop-watch
```

### Source checkout

```sh
node "/path/to/opencode-loop-watch/install.js"
```

To install into a different project, append `--project "/path/to/project"`. Repeating an unchanged install is safe. To replace a previous build or local customization, move the installed plugin folder aside first.

## What triggers a warning

- Signals come from completed automatic compactions and successful text-file reads. The plugin recognizes OpenCode's built-in `read` and simple literal shell reads such as `cat src/app.ts` and `Get-Content -LiteralPath 'src/app.ts'`. Explicit paginated reads, directory listings, pipes and shell expressions do not count.
- A successful file edit, a file change reported by OpenCode, or a manual compaction clears the streak. Each session has its own streak.
- Processing is local and in memory. The plugin never sends a model request or automatically interrupts the session. This release uses the interactive OpenCode v2 terminal.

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

Use `--package-dir` with the extracted npm package to test the release files. Use `--modes builtin shell` to select a subset of the smoke test.

The headless OpenCode and Claude Code tests cover positive findings and clean controls. The Codex smoke test checks a clean CLI stream through a loopback provider. Adapter tests cover streamed tool results and launch failures.

```powershell
python .\tests\smoke_opencode_runs.py C:\path\to\opencode.exe
python .\tests\smoke_codex.py C:\path\to\codex.exe
python .\tests\smoke_claude.py C:\path\to\claude.exe
```

[MIT License](LICENSE)
