# Repair-focused OpenCode retest

The v0.15 [comparison](model-progress-retest.md) differed on `tqdm-1`. Auto Resume started with an edit and passed in 38.135 seconds. Loop Watch searched, edited, and exited with an incorrect result. Its clean retry read the source, edited again, and reached the deadline with the same failed acceptance check. The idle watchdog did not stop either Loop Watch attempt. The verifier's raw assertion did not go into its retry prompt. The v0.15 tool log contains tool names and exit states, so the exact old edits cannot be reconstructed from it.

In the three v0.15 interruption cases, 34 seconds of silence elapsed before stopping the initial workers. All three continued their original session. Two started the new turn with another read and finished without an edit. One edited the monitor implementation, then still failed the independent shutdown check.

The v0.16 Beta 1 action logs show both arms choosing the same incorrect replacement in `tqdm-1`. The replacement removed the outer `enumerate` and still passed `start` positionally to the progress bar. The zero-start check received bare values where it expected `(index, value)` pairs. Loop Watch received that counterexample in the same session. The model read the file again and declared completion without correcting the edit. A fresh fallback reached the deadline. Both arms failed the case in this run.

## Changes tested

- The `modelGenerationIdleMs` timer starts only after a new content chunk arrives. The test run uses 12 seconds between chunks during generation and keeps the previous 34-second general idle window and 45-second startup window. A normal terminal marker clears the short timer, leaving the agent time to complete its tool step.
- Recovery from a stalled reply asks the agent to use completed inspections in the existing session and apply the smallest source edit they support.
- A failed `tqdm-1` verification reports the first concrete failing case with the observed and expected pairs. The hang checks report the operation that timed out. With `resumeOnVerificationFailure`, Loop Watch can feed this observation into the existing session and retain the earlier edit and inspection history.

Both arms use the same pinned Qwen3.5-9B Q4_K_M weights, OpenCode 2.4.6, 145-second time limit with an eight-second verifier reserve, two inference slots, and the same line-edit adapter. Auto Resume 1.2.14 keeps the configured fast profile. Each project starts at the same historical snapshot as in the earlier run. The verifier runs outside the editable workspace and counts a task only after it passes the final check. Each case runs once per arm. The extra three cases each hold one real model response open after an initial inspection, and the six ordinary cases use uninterrupted responses.

The packaged CLI also passed two deterministic checks. A response that ended normally left time for downstream work that exceeded the short timer. A response that stayed open and repeatedly emitted the same counter stopped at the short timer, retried, and passed verification.

## Beta 1 results

| Independent repairs accepted | Loop Watch v0.16 Beta 1 | Auto Resume 1.2.14 |
| --- | ---: | ---: |
| Six ordinary cases | 3 / 6 | 3 / 6 |
| Three cases with an injected model-stream stall | 0 / 3 | 0 / 3 |
| Total | 3 / 9 | 3 / 9 |

The first request submitted to the model matched byte-for-byte within all nine pairs. Loop Watch reached the end of the three stopped workers 12.180 to 12.305 seconds after their last content advance, and continued the original session in each case. In two cases its first action after continuation was a source edit, and both failed the independent check. In `tqdm-exit-1751`, the same short timer interrupted a later response again even though the harness injected only one pause. The local model server was processing another request's prefill during that later interval. [Beta 1 per-trial records](../demo/repair-focused-retest.json)

## Beta 2 changes

After a model-generation timeout, the retry and any fallback use the regular 34-second idle window. The initial attempt keeps the 12-second timer once generation starts. A retry entered after verification failure still starts with the short timer available.

The independent hang reproductions now capture Python thread stacks before the child deadline and return up to three relevant project frames. They also report exceptions raised by a failed repair. The `tqdm-1` verifier records all three input observations in the same run. These observations describe behavior in the candidate workspace at verification time. Neither verifier reads upstream fixes.

In `tqdm-1`, both arms again removed the outer `enumerate`. The check observed bare values for zero and `TypeError` for positive and negative starts. The Loop Watch retry kept the session and received all three failures, but made no further edit. Its generation timer fired during this verification-triggered retry.

## Beta 2 results and acceptance audit

The original verifier reported 4 / 9 for Loop Watch and 3 / 9 for Auto Resume. Both passed 3 / 6 ordinary tasks. Loop Watch passed the original atexit check in 111.095 seconds. All three injected interruptions stopped the initial worker 12.211 to 12.272 seconds after its last generated output. Each continued its original session and attempted a source edit. No continued worker in these three cases was stopped by the short timer.

The prompt for `tqdm-exit-1751` requires explicit `monitor.exit()` to keep waiting for the monitor thread. The original verifier exercised only the atexit path. The generated edit removed the join from both paths.

| Revision or recorded edit | Atexit returns while lock is held | Explicit exit waits for the monitor |
| --- | --- | --- |
| Pinned buggy revision | Fail | Pass |
| Recorded Beta 2 generated edit | Pass | Fail |
| Pinned upstream fix | Pass | Pass |

The explicit-exit audit holds the write lock until the test has observed whether a caller returns, then releases the lock and checks that the monitor terminates. Replaying the exact model edit on the pinned starting snapshot reproduced the regression. The revised verifier includes this assertion before awarding credit. The audited original run awards both arms 3 / 9.

Both arms then repeated `tqdm-exit-1751` with the expanded verifier, the same model weights and the same 145-second budget. Neither passed. Loop Watch continued the session and made another edit, and the atexit callback still blocked. Replacing only this pair leaves the combined score at 3 / 9 for each arm. [Beta 2 per-trial records and audit](../demo/repair-focused-retest-beta2.json)

## Reproduce

Use the existing [nine-case command](opencode-recovery-retest.md#reproduce) with `--model-progress --generation-idle-ms 12000 --resume-on-verification-failure` and a fresh output directory.
