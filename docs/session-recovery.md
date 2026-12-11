# OpenCode session continuation

To continue sessions automatically for a task and a test command, use [the `loop-watch run` quick start](../README.md#run-opencode-with-automatic-recovery). Use a plan for custom launchers, structured verifier feedback, or previewing resumed edits in isolation.

In an OpenCode recovery plan, use `resumeArgv` alongside the initial command and independent verifier. Give the session ID and recovery message separate arguments.

```json
{
  "agent": "opencode",
  "resumeArgv": ["opencode", "run", "--format", "json", "--session", "{{session}}", "{{prompt}}"]
}
```

The retry can continue the original session after an idle or attempt timeout when the independent verifier finds incomplete work. Loop Watch gets the first session ID reported in an OpenCode step-start event. The continuation command needs the same OpenCode session store and working directory as the initial run. OpenCode supplies the earlier conversation, so the continuation message contains the recovery guidance and any configured verifier feedback.

If the initial run never reports a session, the configured ordinary retry is used. Confirmed looping patterns continue to use the ordinary retry. A known failure after continuation can use the optional `fallbackArgv` for a fresh run. The global time limit and final verification still apply. `continuedSession: true` in the attempt report indicates that Loop Watch used the continuation command.

Set `resumeOnVerificationFailure: true` with `retryOnVerificationFailure: true` and `verifierFeedback: true` to continue the same session when the initial attempt fails its check and the verifier supplies structured feedback. The agent can review its original edit and the new observation in one conversation.

With `resumeFallbackOnNewFeedback: true` and a configured `fallbackArgv`, the last attempt can continue the existing session after a previous continuation. The resumed worker must have exited normally and the verifier must report a new observation. Duplicate records of the same failure count as one observation when choosing the route. The configured fallback command still handles a repeated failure or an interrupted retry.

Set `resumeEditFirst: true` when the continuation command uses a compatible provider adapter. Loop Watch passes `LOOP_WATCH_RESUME_EDIT_FIRST=1` to resumed child processes and `0` to initial and fresh fallback processes in the plan. The [packaged Python adapter helper](../adapters/opencode_resume.py) builds an edit request from the original task, completed OpenCode tool results, prior edits, and the latest verifier observations.

The local adapter offers an edit and one bounded request for missing source. It trims that request to an unseen range and then offers an edit. A request for already visible lines is sent back to the model with the edit schema, without a tool read. If the transcript has no completed source evidence, the adapter uses its usual tool choices.

During a resumed run, the adapter checks each proposed edit before sending it to OpenCode. It rejects an unchanged replacement and an exact replay of an edit recorded before the verifier returned feedback. The packaged `revise_resumed_action` helper accepts the normalized proposal, the retained context, and an edit-only callback. It can make one in-place correction request with the current target lines and verifier observations under the original deadline. If the revised proposal is still a duplicate, OpenCode receives an incomplete result and the verifier still determines the task outcome.

With `previewResumedEdits: true`, the continuation receives a `LOOP_WATCH_PREVIEW_EDITS` contract containing the plan verifier's argument array, its timeout, and the resumed attempt deadline. The [preview helper](../adapters/preview_edit.py) applies the exact edit to a disposable workspace copy and runs the same verifier there. Workspace arguments can use `{{workspace}}`. The copy contains regular project files and directories and omits Git metadata. Failed drafts get one inline correction with their observed counterexample. A timeout or a failed second preview withholds the edit. A passed preview forwards the approved edit for OpenCode to apply and the ordinary verifier still checks the live workspace.

Set `revisionReserveMs` to reserve a part of the resumed attempt for an edit-only revision. The local adapter limits the reservation to half of the time remaining when a resumed worker first requests a model response. It uses the earlier deadline for the draft and its preview, then releases the reserved time for the next edit. A draft that reaches its cutoff hands over the existing verifier evidence. A failed isolated preview hands over its concrete failure together with current numbered source around the edit and relevant reported locations. A worker consumes the reserved window once. After a preview passes, subsequent requests can finish the turn within the original deadline.

The native OpenCode smoke test exercised a silent run after a saved checkpoint. Loop Watch stopped the original process, continued its session in a new worker, and verified the resulting artifact. Run the scripted smoke test with the pinned OpenCode executable.

```sh
python tests/recovery_match.py /path/to/opencode \
  --systems loop-watch-idle --tasks silence --resume-session --repeat 1 \
  --output results/native-opencode-continued
```
