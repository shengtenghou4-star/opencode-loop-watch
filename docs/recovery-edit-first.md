# Resumed edits from retained context

In the [prior retest](recovery-feedback-pilot.md), Loop Watch continued the `tqdm-1` session with fresh verifier feedback and about 25 seconds left. The model reread the source and reached the deadline before another edit.

This run enables `resumeEditFirst` and a compatible local adapter. The first tool-bearing request after a continuation combines the original task, completed source reads and edits already present in the OpenCode conversation, and the latest verifier feedback. It offers a source edit and one targeted request for missing lines. That request can read up to 24 unseen lines and is followed by an editing request. A request for already visible lines goes back to the model with the edit-only schema and triggers no OpenCode read. A session without usable source in its tool history keeps the normal action set. OpenCode executes the model's selected edits.

Both arms run OpenCode 2.4.6 with the same Qwen3.5-9B Q4_K_M weights, tool adapter, prompts, pinned revisions, and 145-second budget with eight seconds reserved for verification. Auto Resume 1.2.14 uses the previous fast profile. Only Loop Watch's resumed runs opt into the edit policy. The three historical hangs each inject one controlled stream stall. The independent exit verifier still checks behavior during interpreter shutdown and explicit monitor exit. Each case runs once per arm.

Two deterministic tests used the native OpenCode executable and a scripted local model endpoint. In the first, a requested reread of already available lines yielded one native edit and no native read. In the second, a previously unseen line was read and then the model edited. Both passed the independent fixture verifier.

## Nine-case results with the original verifier

| Accepted repairs | Loop Watch v0.17 Beta | Auto Resume 1.2.14 |
| --- | ---: | ---: |
| Six ordinary repair cases | 3 / 6 | 3 / 6 |
| Three cases with an injected stream stall | 0 / 3 | 0 / 3 |
| Total | 3 / 9 | 3 / 9 |

The first model request matched byte-for-byte within all nine pairs. In each stall case, Loop Watch continued the original session and its first tool call was a source edit. None of those edits passed its independent check. In `tqdm-1`, the first resumed tool call submitted the same rejected line replacement. The model later reread the source and the case still failed. In the ordinary `tqdm-3` case, the 12-second timer also fired once during the initial attempt. No artificial stall was scheduled for that case.

## Acceptance audit for tqdm-5

Both patches passed the original truth-testing check. Replaying the recorded edits on the pinned starting revision showed that a disabled bar over a three-element list still had `total=None` in both arms. The task also asks to preserve inferred totals. The starting revision fails this additional check and the pinned upstream fix passes it. The expanded verifier checks inferred totals for nonempty and empty lists, keeps explicit positive and zero totals, and leaves an unsized iterator's total unknown.

The stricter case was rerun for both arms with the same model and 145-second budget. Both again failed the inferred-total check. Replacing that pair in the original comparison leaves **2 / 9 for each arm**, with both passing two ordinary cases and zero interrupted cases. [Per-trial results and acceptance audit](../demo/recovery-edit-first.json)

## Reproduce

Use the [nine-case retest command](repair-focused-retest.md#reproduce) with `--resume-fallback-on-new-feedback --resume-edit-first` and a fresh output directory. Commit `e16efc2` contains the verifier used for the original full run. The stricter paired retest uses the updated verifier and `--cases tqdm-5`.
