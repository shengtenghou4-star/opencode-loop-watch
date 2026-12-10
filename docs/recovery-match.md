# Recovery comparison

This comparison runs OpenCode v2.4.6 with Loop Watch, with `opencode-auto-resume` 1.2.14, and without recovery. It tests the competitor's default settings and a second configuration with shorter inactivity and polling intervals. The harness verifies that the competitor's setup ran in the OpenCode server and that its event subscription is available. The instrumentation delegates to the original package. [OpenCode Auto Resume](https://github.com/Mte90/opencode-auto-resume)

Every trial starts with the same fixture in a fresh workspace and uses the same loopback provider and task prompt. The provider sends scripted model responses to the actual OpenCode processes. In the three recoverable loop scenarios, it repeats the original action plan until it receives new steering. A distinct steering message produces the same productive sequence for every system. The suite also includes a healthy task, a premature completion claim, and a loop that ignores steering. The request cap and 25-second wall-clock budget apply per trial. Two attempts of the same scenario start from separate workspaces.

The verifier checks the file or runs signed-integer assertions outside the agent's writable test file. The report counts accepted output and includes requests to the fixture provider, including auxiliary requests.

## Results

| Configuration | Verified tasks | Fixture requests |
| --- | ---: | ---: |
| Loop Watch recovery | 8 / 12 | 150 |
| OpenCode Auto Resume defaults | 2 / 12 | 219 |
| OpenCode Auto Resume short intervals | 2 / 12 | 221 |
| OpenCode without recovery | 2 / 12 | 220 |

| Scenario | Loop Watch | Auto Resume defaults | Auto Resume short intervals | OpenCode |
| --- | ---: | ---: | ---: | ---: |
| Two-file read loop | 2 / 2 | 0 / 2 | 0 / 2 | 0 / 2 |
| Four-file read loop | 2 / 2 | 0 / 2 | 0 / 2 | 0 / 2 |
| Repeating the same failed test | 2 / 2 | 0 / 2 | 0 / 2 | 0 / 2 |
| Healthy task with new inputs between rereads | 2 / 2 | 2 / 2 | 2 / 2 | 2 / 2 |
| Premature completion claim | 0 / 2 | 0 / 2 | 0 / 2 | 0 / 2 |
| Loop that ignores steering | 0 / 2 | 0 / 2 | 0 / 2 | 0 / 2 |

The short-interval competitor logged retries that did not reach the provider in the recorded read-loop runs. The Loop Watch retries reused a checkpoint written by the original attempt. These results describe recovery behavior with scripted responses and this budget. [Machine-readable results](../demo/recovery-match.json)

## Reproduce

From the checkout, download and extract the pinned competitor package and run the harness. The benchmark uses isolated OpenCode config and data directories with a local scripted provider.

```sh
mkdir -p results/recovery-competitors
npm pack opencode-auto-resume@1.2.14 --ignore-scripts --pack-destination results/recovery-competitors
tar -xf results/recovery-competitors/opencode-auto-resume-1.2.14.tgz -C results/recovery-competitors
python tests/recovery_match.py /path/to/opencode --plugin-dir results/recovery-competitors/package --repeat 2 --jobs 6
```

The harness writes per-trial reports and logs plus a summary to `results/recovery-match`. Its short-interval settings are included in the summary.
