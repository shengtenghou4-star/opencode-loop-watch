# Isolated verification of resumed edits

The [preceding retest](recovery-repeated-edits.md) showed that an inline correction could replace a rejected duplicate without fixing the underlying bug. The compatible adapter now uses the plan's verifier before an edit reaches the live workspace.

On a continued turn, the adapter copies the current workspace into a disposable directory. It stages the normalized exact edit in the copy and invokes the plan verifier there. A pass authorizes OpenCode to receive that edit. A failed check gives the model the rejected replacement and the verifier's observed versus expected result in the same provider request. One revised draft can go through the same check. A timeout, an ambiguous edit target, or a second rejected draft leaves the live source unchanged. The ordinary verifier still checks the live workspace before scoring the task.

Both arms use Qwen3.5-9B Q4_K_M, OpenCode 2.4.6, and a 145-second task budget with eight seconds reserved for verification. The preview and its inline correction consume the existing budget. Only the resumed Loop Watch arm enables the preview policy. All nine case revisions and the independent verifier blob are unchanged from the [completed strict comparison](recovery-repeated-edits.md#nine-case-results). The three historical hangs receive the same controlled stream stall as before.

Two native OpenCode smoke cases used a scripted provider. In the first, the initial preview reported rate 4 where the verifier expected 7. The next draft passed in its own copy, and one native edit made it to the original workspace. In the second, both previews failed and no edit was forwarded.

## The tqdm-1 continuation

The first resumed proposal repeated the existing line and was rejected before staging. The second was staged and failed with `TqdmKeyError` because it sent `start` to the progress-bar constructor. The adapter returned that exact verifier error in a third model call inside the same provider request. The task hit its deadline before the model completed a different patch. OpenCode received no edit from the continuation. Auto Resume passed this case.

## Results with the supplemented verifier

| Accepted repairs | Loop Watch v0.18 Beta | Auto Resume 1.2.14 |
| --- | ---: | ---: |
| Six ordinary repair cases | 3 / 6 | 3 / 6 |
| Three cases with an injected stream stall | 0 / 3 | 0 / 3 |
| Total | 3 / 9 | 3 / 9 |

All nine pairs submitted identical first model requests. Both systems passed `pysnooper-3` and `tqdm-4`. Loop Watch also passed `tqdm-5` in its initial attempt, and Auto Resume also passed `tqdm-1`.

Three real drafts reached isolated verification. The verifier rejected the drafts in `tqdm-1`, `tqdm-lock-469`, and `tqdm-monitor-527`, and the adapter withheld all three edits. Each case reached the deadline before the corrected draft returned. In the third interrupted case, `tqdm-exit-1751`, the resumed model did not complete a draft before the time limit. [Per-trial records and preview feedback](../demo/recovery-isolated-preview.json)

## Reproduce

Use the [previous nine-case command](recovery-repeated-edits.md#reproduce) with `--preview-resumed-edits` and a fresh output directory. Enable `previewResumedEdits` in a compatible OpenCode recovery plan to use the packaged adapter contract.
