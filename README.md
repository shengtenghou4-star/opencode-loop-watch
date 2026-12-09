# Loop Watch for OpenCode

Get a warning when OpenCode keeps rereading the same files after context compaction.

![Two OpenCode runs with the same task. The 64K run shows a read-loop warning. The 96K run writes the result with no warning.](demo/loop-watch.gif)

The demo summarizes two recorded OpenCode terminal runs and shows the actual warning text.

Loop Watch reads live OpenCode terminal events. It warns when at least two files appear in three consecutive automatic compaction cycles without an observed file change. The warning is tied to the session and appears once per execution. OpenCode's desktop notification settings also apply when the terminal is unfocused.

## Install from a local checkout

Tested with the OpenCode **2.4.6 terminal UI** on Windows. Put the `package.json`, `tui.js`, and `read-loop.js` files in `.opencode/plugins/opencode-loop-watch/` inside the project where you use OpenCode. Restart OpenCode and run `/plugins` to check that `loop-watch` is active.

Run from the project where you want the plugin, and substitute your checkout path.

```powershell
$plugin = '.opencode/plugins/opencode-loop-watch'
$source = 'C:/path/to/opencode-loop-watch'
New-Item -ItemType Directory -Force -Path $plugin | Out-Null
Copy-Item "$source/package.json", "$source/tui.js", "$source/read-loop.js" -Destination $plugin
```

```sh
mkdir -p .opencode/plugins/opencode-loop-watch
source_dir=/path/to/opencode-loop-watch
cp "$source_dir/package.json" "$source_dir/tui.js" "$source_dir/read-loop.js" .opencode/plugins/opencode-loop-watch/
```

## What triggers a warning

- Signals come from completed OpenCode `read` calls for text files without an explicit page limit and completed automatic compactions. Explicit later-page reads and directory listings do not count.
- A successful file edit, a file change reported by OpenCode, or a manual compaction clears the streak. Each session has its own streak.
- Processing is local and in memory. The plugin never sends a model request or automatically interrupts the session. Shell-based reads, headless runs, and other agents are outside this release's coverage.

## Reproduce the demo

The demo uses the real OpenCode terminal, a scripted local model, and test files. It extends the reproduction for [OpenCode issue #68563](https://github.com/anomalyco/opencode/issues/68563). The model responses and reported token counts are scripted. OpenCode performs the actual reads, compactions, and writes.

| Context window | Successful reads | Completed compactions | Output verified | TUI warning |
| --- | ---: | ---: | --- | --- |
| 65,536 | 9 | 3 | No | Yes |
| 98,304 | 3 | 0 | Yes | No |

Run the detector tests with Node.js, with no npm dependencies to install.

```sh
node --test tests/read-loop.test.js
```

The Windows smoke test starts the real TUI in a disposable project and checks the rendered alert and the output file. It needs Python, `pywinpty`, `pyte`, and an OpenCode v2 executable.

```powershell
python -m pip install pywinpty pyte
python .\tests\smoke_windows.py C:\path\to\opencode.exe
```

[MIT License](LICENSE)
