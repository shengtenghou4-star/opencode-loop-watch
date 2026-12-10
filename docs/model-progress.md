# Model progress during buffered tool calls

When a model adapter buffers a reply before delivering a complete tool call, opt into `modelProgress: true` alongside `idleTimeoutMs` in the recovery plan. The trusted wrapper writes the following line to the same JSONL stream as the agent events whenever work advances.

```json
{"type":"loop-watch.model-progress","processed":120}
```

`processed` is a cumulative positive integer for that attempt. Count prefill work when the provider reports that its processed-token counter advanced. Increase the counter for genuinely new output as well. A fresh attempt starts a fresh count. A repeated or smaller value leaves the timer alone, as do connection events and heartbeat messages. The report exposes the number of accepted progress events under `execution.inactivity.modelProgressEvents`. The overall deadline and independent verifier still control the task outcome.

The local benchmark adapter reads the llama.cpp SSE prompt-progress field and output deltas. It preserves the underlying action schema and delivers the completed tool call to OpenCode. The relay separates progress by attempt, so output left over from a stopped worker cannot extend the idle timer of its replacement. The interrupted-stream cases hold the response open after a genuine fragment. With no further progress, the same idle window can stop the worker and continue its OpenCode session. [llama.cpp server documentation](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md)

Adapters that can distinguish generated output from prefill can set `"phase":"generation"` on progress events for new output. With `modelGenerationIdleMs` set below `idleTimeoutMs`, the first such event starts a separate timer and later generation advances refresh it. Emit `{"type":"loop-watch.model-response-ended","processed":120}` at the end of the response using the latest progress count. This clears the generation timer while the agent processes the result. A completed-response event does not count as new work. The separate timer leaves the regular startup and prefill budgets available to work that has yet to produce output.

After the generation timer interrupts an attempt, the continuation uses the regular idle window for the rest of that task. This allows time for the model to rebuild the session context and share inference capacity with other requests. The task deadline still applies.
