import assert from "node:assert/strict"
import test from "node:test"
import { recoveryHistory, recoveryMetadata, recoveryPrompt } from "../tui-evidence.js"

function tool(name, input, output, metadata) {
  return { type: "tool", name, executed: false,
    state: { status: "completed", input, content: [{ type: "text", text: output }], metadata } }
}

function evidence(history, diff, directory) {
  const prompt = recoveryPrompt(history, diff, directory)
  return JSON.parse(prompt.slice(prompt.indexOf("\n{")))
}

test("recovery carries the current patch, repeated files, and an actual failing assertion across compaction", () => {
  const directory = "D:/Projects/Example"
  const messages = [
    { type: "user", id: "old-task" },
    { type: "shell", status: "exited", command: "npm test", exit: 1, output: { output: "outdated task" } },
    { type: "idle" },
    { type: "user", id: "current-task" },
    { type: "assistant", content: [tool("read", { path: "D:/Projects/Example/src/math.py" }, "Read file src/math.py")] },
    { type: "compaction" },
    { type: "assistant", content: [
      tool("read", { path: "src/math.py", offset: 8, limit: 12 }, "Read file src/math.py"),
      tool("shell", { command: "python -m unittest -v" }, "\x1b[31mAssertionError: 0 != -3\x1b[0m", { exit: 1 }),
      tool("shell", { command: "echo an unrelated error" }, "wrong output", { exit: 1 }),
    ] },
    { type: "idle" },
    { type: "user", id: "recovery", metadata: recoveryMetadata },
  ]
  const history = recoveryHistory(messages)
  assert.equal(history.from, "current-task")
  assert.equal(history.to, "recovery")
  const diff = [{ file: "tests/test_math.py", patch: "@@ -2 +2 @@\n+assert subtract(0, 3) == -3", additions: 1, deletions: 0 }]
  const result = evidence(history, diff, directory)
  assert.deepEqual(result.repeatedReads, [{ file: "src/math.py", count: 2 }])
  assert.match(result.currentChanges[0].patchExcerpt, /assert subtract/)
  assert.deepEqual(result.lastFailedTest, { command: "python -m unittest -v", exit: 1, output: "AssertionError: 0 != -3" })
})

test("recovery drops stale tests after a later success and uses recorded changed files if a diff is unavailable", () => {
  const history = recoveryHistory([
    { type: "user", id: "old-location" },
    { type: "location-switched" },
    { type: "user", id: "new-location" },
    { type: "assistant", content: [
      tool("write", { path: "proof.txt" }, "Wrote proof.txt"),
      tool("shell", { command: "npm test" }, "earlier failure", { exit: 1 }),
      tool("shell", { command: "npm test" }, "passed", { exit: 0 }),
    ] },
  ])
  assert.equal(history.from, "new-location")
  assert.deepEqual(evidence(history, undefined), { filesChangedEarlierInSession: ["proof.txt"] })
  assert.doesNotMatch(recoveryPrompt(history, []), /proof\.txt|earlier failure/)
})
