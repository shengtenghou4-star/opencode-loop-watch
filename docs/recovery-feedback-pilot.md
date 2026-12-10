# Same-session verification pilot

The [previous comparison](repair-focused-retest.md) found two separate limits. In `tqdm-1`, the short model-generation timer interrupted a retry that had started because of a failed check. In the stream-stall cases, the last attempt could start with a fresh conversation after the resumed agent had made an edit and received a new counterexample.

The 12-second window now applies only to the initial attempt after generation begins. Retries and fallbacks retain the 34-second general inactivity window and the shared 145-second task budget. With `resumeFallbackOnNewFeedback` enabled, a cleanly exited continuation can spend its final attempt correcting a new observation in the same session. The fallback command still handles repeated observations or an interrupted continuation.

This paired pilot runs `tqdm-1` and two historical hangs, `tqdm-exit-1751` and `tqdm-monitor-527`. It keeps the stricter exit check that verifies both interpreter shutdown and the behavior of explicit `monitor.exit()`. Both systems use the same Qwen3.5-9B Q4_K_M weights, OpenCode 2.4.6 and a 145-second budget with an eight-second verification reserve. The two hang cases each inject one model-stream stall. The pilot covers three tasks, so its result is reported independently of the full nine-case comparison.

## Beta 3 pilot

| Case | Loop Watch Beta 3 | Auto Resume 1.2.14 |
| --- | --- | --- |
| `tqdm-1` | Fail | Pass |
| `tqdm-exit-1751` | Fail | Fail |
| `tqdm-monitor-527` | Fail | Fail |

In `tqdm-1` the verification-led continuation ran to a normal exit and produced a second edit. This removed the `TypeError` but still returned values without indices. The verifier supplied a changed counterexample, and the Beta 3 rule used the fresh fallback because the first continuation had also been triggered by verification. Its remaining execution budget was about two seconds.

In both injected-stall cases, the continuation exited normally after producing an edit. The same failure still reproduced, so the configured fallback started a fresh session. The 12-second timer did not interrupt any continuation in the pilot.

## Beta 4 follow-up

A new verifier observation can now retain the existing session even when the previous continuation was itself verification-led. The existing attempt count and overall deadline still apply. Duplicate failure records leave the route unchanged. The same-session correction prompt asks the model to use prior inspections and its previous edit before reading more source. The packaged CLI passed the focused timeout and fallback tests.

The paired `tqdm-1` follow-up used the same 145-second budget and the same model. Both arms failed. Loop Watch continued the original session twice, including the last attempt after the counterexample changed. It had 24.597 seconds for that attempt, read the source again, and reached the deadline before making another edit. The final verifier still observed bare values where it expected index-value pairs. [Pilot and follow-up per-trial records](../demo/recovery-feedback-pilot.json)

## Reproduce

Use the [existing retest command](repair-focused-retest.md#reproduce) with `--resume-fallback-on-new-feedback` and replace the case list with `--cases tqdm-1 tqdm-exit-1751 tqdm-monitor-527`.
