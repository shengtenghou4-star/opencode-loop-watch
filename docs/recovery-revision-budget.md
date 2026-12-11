# Reserving time for a verified revision

In the [previous test](recovery-isolated-preview.md), three resumed drafts failed isolated verification. In each case the model reached the task deadline before returning a corrected draft.

With `revisionReserveMs` configured, the resumed adapter divides the remaining attempt when it receives the first model request. The draft and its preview use the earlier deadline. A failed preview immediately releases the reserved time to an edit-only revision. When the draft reaches the earlier cutoff without a complete action, the adapter closes that model connection and uses the preceding verifier feedback to start the revision. The revised draft is still checked in an isolated workspace. The ordinary verifier keeps its reserved time. The resumed worker consumes the correction window once and can finish after the accepted edit.

The local revision prompt includes the original task, current numbered source near the proposed edit and verifier stack locations, and the observed failures. Cases without a mapped source location can use the retained session context. The benchmark requests up to 38 seconds for revision, limited to half of the remaining resumed attempt. This divides the existing time rather than increasing it.

Three scripted native OpenCode cases tested the handoff. The corrected draft passed and was applied after a failed preview. The two-failure control left the live source unchanged. The draft-cutoff case terminated a stalled model response, delivered the existing counterexample and current source to a new model call within the same provider request, and applied the verified correction.

The nine real cases use the same supplemented verifier, pinned project revisions, local Qwen3.5-9B Q4_K_M weights, OpenCode 2.4.6, 145-second task budget, and eight-second final verification reserve as the previous comparison. Auto Resume 1.2.14 uses the same fast profile.

## Diagnostic run

In the intermediate run, the first resumed proposal for `tqdm-1` was an unchanged edit. The draft window reached its cutoff on the follow-up, and the adapter started an edit-only revision with 37.446 seconds left. It supplied the current numbered source and the original verifier's failing index examples. The revision put `start` on `enumerate`, passed in the temporary workspace, and was forwarded to OpenCode. The final independent verifier accepted the live workspace even though the worker reached its process deadline. Auto Resume also passed this case. The same run exposed overlapping requests trying to use the reserve in another case. The final run starts over with a single atomic claim per worker. A local concurrent request test confirmed two requests could claim only one revision window and forward only one verified edit.

## Final nine-case comparison

| Accepted by the supplemented verifier | Loop Watch v0.18 Beta 2 | Auto Resume 1.2.14 |
| --- | ---: | ---: |
| Six ordinary repair cases | 3 / 6 | 3 / 6 |
| Three cases with an injected stream stall | 0 / 3 | 0 / 3 |
| Total | 3 / 9 | 3 / 9 |

Both arms passed `pysnooper-3` and `tqdm-4`. Loop Watch also passed `tqdm-5` on its initial attempt, and Auto Resume also passed `tqdm-1`. The first model inputs matched byte-for-byte within all nine pairs.

Four real cases reached the draft cutoff and entered the reserved revision window. All four received focused numbered source, with 22.767 to 37.668 seconds remaining when revision began. All four reached the revision deadline before the model returned a complete edit. No candidate from those resumed requests reached isolated verification in the final run. The earlier `tqdm-1` pass remains diagnostic evidence from the interrupted intermediate run. [Per-trial results and revision timings](../demo/recovery-revision-budget.json)

## Reproduce

Use the [previous nine-case command](recovery-isolated-preview.md#reproduce) with `--revision-reserve-ms 38000` and a fresh output directory.
