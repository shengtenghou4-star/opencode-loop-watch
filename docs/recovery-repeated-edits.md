# Revising a rejected edit in the same OpenCode request

In the [previous comparison](recovery-edit-first.md), the first resumed action for `tqdm-1` submitted the same line replacement that the verifier had already rejected. The resumed turn only proceeded to another read and an identical replacement.

The compatible adapter now intercepts unchanged edits and exact replays of earlier edits associated with verifier failures in the continued session. It sends the current target lines and the latest counterexample into one edit-only correction request within the same OpenCode provider request. This request uses the same model and consumes the existing deadline. A second rejected proposal produces an incomplete result without a native edit. The case is scored by the external verifier.

Two native OpenCode smoke fixtures exercised this path with a scripted model endpoint. In the first, the adapter rejected the repeated edit and forwarded the second proposal, which changed the file and passed. In the second, it rejected both proposals and forwarded zero edits. Each fixture used one resumed attempt, with two model calls inside its first provider request.

The nine-case run retains the existing weights, 145-second budget, eight-second verification reserve, and two inference slots for each paired system. Both arms use identical starting revisions and source hints. The three historical hangs each receive one controlled model-stream stall. This full run starts with the supplemented verifier for inferred disabled totals and ordinary monitor exit. The verifier file is byte-identical to the one recorded in commit `8f02145`.

## What happened in tqdm-1

The continuation proposed the same line as the initial patch. The adapter rejected it as unchanged and used the second model call in that provider request to ask for a different repair. OpenCode received one edit. The new patch changed the file by making `start` a keyword argument to the progress-bar constructor. The task requires that `start` determine the indices returned by `enumerate`. The replacement still failed the independent verifier, and Auto Resume also failed this case.

## Nine-case results

| Accepted by the supplemented verifier | Loop Watch Beta 2 | Auto Resume 1.2.14 |
| --- | ---: | ---: |
| Six ordinary repair cases | 2 / 6 | 2 / 6 |
| Three cases with an injected stream stall | 0 / 3 | 0 / 3 |
| Total | 2 / 9 | 2 / 9 |

The first model input matched byte-for-byte within each pair. Both arms passed `pysnooper-3` and `tqdm-4`. The full comparison recorded one duplicate edit rejection, in `tqdm-1`. Two model calls were made inside that OpenCode provider request, and one changed edit was forwarded. The verifier rejected the changed edit. [Per-trial records](../demo/recovery-repeated-edits.json)

## Reproduce

Use the [nine-case command](recovery-edit-first.md#reproduce) with the current Loop Watch checkout and the existing `--resume-fallback-on-new-feedback --resume-edit-first` flags. Use a fresh output directory.
