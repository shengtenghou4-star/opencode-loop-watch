# Loop Watch for OpenCode

Get a warning when OpenCode keeps rereading the same files after context compaction.

![Two OpenCode runs with the same task. The 64K run shows a read-loop warning. The 96K run writes the result with no warning.](demo/loop-watch.gif)

The demo summarizes two recorded OpenCode terminal runs and shows the actual warning text.

Loop Watch reads live OpenCode terminal events. It warns when at least two files appear in three consecutive automatic compaction cycles without an observed file change. The warning is tied to the session and appears once per execution. OpenCode's desktop notification settings also apply when the terminal is unfocused.

## Install

Tested with the OpenCode **2.4.6 terminal UI** on Windows. Run one of these commands from the project where you want Loop Watch. This creates a project-local installation under `.opencode/plugins/opencode-loop-watch/`. Reopen OpenCode and run `/plugins` to check that `loop-watch` is active.

### Downloaded package

Download [`opencode-loop-watch-0.2.0.tgz`](https://github.com/shengtenghou4-star/opencode-loop-watch/releases/download/v0.2.0/opencode-loop-watch-0.2.0.tgz) from the [GitHub Beta release](https://github.com/shengtenghou4-star/opencode-loop-watch/releases/tag/v0.2.0).

```sh
npm exec --offline --yes --package="/path/to/opencode-loop-watch-0.2.0.tgz" -- opencode-loop-watch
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

[MIT License](LICENSE)
