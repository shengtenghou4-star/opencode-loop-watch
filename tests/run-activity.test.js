import assert from "node:assert/strict"
import test from "node:test"
import { isAgentActivity } from "../run-activity.js"

test("Codex inactivity listens for completed work or visible output", () => {
  assert.ok(isAgentActivity("codex", { type: "item.completed", item: { id: "item_1", type: "file_change" } }))
  assert.ok(isAgentActivity("codex", { type: "item.updated", item: { id: "item_2", aggregated_output: "Compiling" } }))
  assert.equal(isAgentActivity("codex", { type: "item.started", item: { id: "item_3", type: "command_execution" } }), false)
  assert.equal(isAgentActivity("codex", { type: "turn.started" }), false)
})

test("Claude inactivity listens for assistant blocks, tool results and nonempty partial output", () => {
  assert.ok(isAgentActivity("claude", { type: "assistant", message: { content: [{ type: "tool_use", id: "tool_1" }] } }))
  assert.ok(isAgentActivity("claude", { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool_1" }] } }))
  assert.ok(isAgentActivity("claude", { type: "stream_event", event: {
    type: "content_block_delta", delta: { type: "text_delta", text: "Writing the new function" },
  } }))
  assert.equal(isAgentActivity("claude", { type: "stream_event", event: { type: "ping" } }), false)
  assert.equal(isAgentActivity("claude", { type: "user", message: { content: [{ type: "text", text: "A prompt" }] } }), false)
})
