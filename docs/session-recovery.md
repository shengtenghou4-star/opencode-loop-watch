# OpenCode session continuation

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

With `resumeFallbackOnNewFeedback: true` and a configured `fallbackArgv`, the last attempt can continue the existing session after an interrupted run has already been resumed. The resumed worker must have exited normally and the verifier must report a new observation. This gives the model one verification-led correction in that session within the existing attempt count. The configured fallback command still handles a repeated failure or an interrupted retry.

The native OpenCode smoke test exercised a silent run after a saved checkpoint. Loop Watch stopped the original process, continued its session in a new worker, and verified the resulting artifact. Run the scripted smoke test with the pinned OpenCode executable.

```sh
python tests/recovery_match.py /path/to/opencode \
  --systems loop-watch-idle --tasks silence --resume-session --repeat 1 \
  --output results/native-opencode-continued
```
