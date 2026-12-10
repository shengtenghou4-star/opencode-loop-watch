# Coding-agent loop guards

This comparison covers projects that detect repeated or stalled actions in an active coding-agent session. GitHub star counts were checked on December 9, 2026. They measure adoption within this sample.

| Project | Public feature | Stars |
| --- | --- | ---: |
| [OpenCode Anti-Loop](https://github.com/joeyism/opencode-anti-loop) | Blocks individual OpenCode tool calls and asks the agent to change approach. | 8 |
| [OpenCode Watchdog](https://github.com/DukeLog/opencode-watchdog) | Alerts OpenCode when a background shell command or subagent goes silent or repeats output. | 4 |
| [DedrooM](https://github.com/Devaretanmay/dedroom) | Intercepts tool calls in a proxy for loop detection and context compression. | 3 |
| [loopguard](https://github.com/ruslanlap/loopguard) | Tails coding-agent transcripts, detects repetitions or stalls, and sends alerts. | 3 |
| [Heartbeat](https://github.com/matantsach/heartbeat) | Detects stalls and nudges or blocks tool calls in Claude Code and Copilot CLI. | 1 |
| [loop-guard](https://github.com/bjmiller/loop-guard) | Uses hooks to issue recovery prompts and save a handoff after repeated loops. | 0 |
| [Loop Watch](https://github.com/shengtenghou4-star/opencode-loop-watch) | Watches live JSONL from three agents, records evidence, and ships a replay suite in the v0.8 source. | 0 |

Use the [labeled replay suite](../examples/evaluate/manifest.json) to track healthy tasks interrupted, loops missed, and the line that triggered intervention. Use the [live OpenCode smoke test](../tests/smoke_guard.py) to measure completed tool actions, model requests, and confirmed task output. External detectors need to be run on the same traces or equivalent live tasks before making a quality ranking.

The current guard can stop a run while preserving the trace and workspace. Several peers intervene at a tool boundary and attempt recovery within the session. A recovery evaluation needs to measure whether the task ultimately passes its independent verifier and how many additional requests it takes.
