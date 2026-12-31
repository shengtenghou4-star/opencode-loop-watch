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

test("long TAP recovery keeps the failed test name and final count in both message formats", () => {
  const output = "not ok 7 - keeps two lines\n" + "ok - cleanup\n".repeat(180) + "# fail 1"
  for (const message of [
    { type: "shell", status: "exited", command: "node --test", exit: 1, output: { output } },
    { type: "assistant", content: [tool("shell", { command: "node --test" }, output, { exit: 1 })] },
  ]) {
    const excerpt = evidence({ messages: [message] }).lastFailedTest.output
    assert.match(excerpt, /^not ok 7 - keeps two lines\n/)
    assert.match(excerpt, /# fail 1$/)
    assert.ok(excerpt.length <= 1_800)
  }
})

test("shell recovery retains a TAP failure above a long passing tail without carrying nearby output", () => {
  const output = [
    "not ok 1 - old failure", "unrelated setup detail",
    "\x1b[31mnot ok 2 - keep multiline note\x1b[0m", "unrelated assertion value",
    "ok - pass\r\n".repeat(300), "# fail 2",
  ].join("\r\n")
  const history = { messages: [{ type: "shell", status: "exited", command: "node --test", exit: 1, output: { output } }] }
  const failure = evidence(history).lastFailedTest
  assert.equal(failure.exit, 1)
  assert.match(failure.output, /^not ok 2 - keep multiline note\n/)
  assert.match(failure.output, /# fail 2$/)
  assert.doesNotMatch(failure.output, /old failure|unrelated|\x1b/)
  assert.ok(failure.output.length <= 1_800)
})

test("tool recovery finds a failed test in an earlier text part and omits parameter values", () => {
  const failed = tool("bash", { command: "pytest" }, "FAILED test_note.py::test_save[private-value] - extra detail", { metadata: { exit: 1 } })
  failed.state.content.push({ type: "file", text: "FAILED private.py::test_hidden" },
    { type: "text", text: "warning\n".repeat(320) + "1 failed, 200 passed" })
  const history = { messages: [{ type: "assistant", content: [failed] }] }
  const failure = evidence(history).lastFailedTest
  assert.match(failure.output, /^FAILED test_note\.py::test_save\n/)
  assert.match(failure.output, /1 failed, 200 passed$/)
  assert.doesNotMatch(failure.output, /private|extra detail/)
  assert.ok(failure.output.length <= 1_800)
  history.messages.push({ type: "shell", status: "exited", command: "pytest", exit: 0 })
  assert.doesNotMatch(recoveryPrompt(history), /lastFailedTest/)
})

test("recovery keeps the original tail if no header is found or a failure is already visible", () => {
  for (const suffix of ["build failed", "not ok 3 - already visible", "ok - passed"]) {
    const output = "x".repeat(2200) + "\n" + suffix
    const history = { messages: [{ type: "shell", status: "exited", command: "npm test", exit: 1, output: { output } }] }
    assert.equal(evidence(history).lastFailedTest.output, output.slice(-1_800))
  }
})

test("an earlier header cannot pull absolute paths or colon-delimited details into the tail", () => {
  function excerpt(header) {
    const output = header + "\n" + "x".repeat(2_000) + "\nsummary"
    const failed = tool("shell", { command: "npm test" }, output, { exit: 1 })
    return evidence({ messages: [{ type: "assistant", content: [failed] }] }).lastFailedTest.output
  }
  assert.match(excerpt("not ok 7 - divisão por três"), /^not ok 7 - divisão por três\n/)
  assert.match(excerpt("not ok 7 - account: hidden"), /^not ok 7\n/)
  for (const path of ["/home/private", "C:/private", "C:\\private", "../private"]) {
    assert.doesNotMatch(excerpt("FAILED " + path + "/test_note.py::test_save"), /FAILED|private/)
  }
})

test("recovery ignores a partial header at the scan boundary and avoids cutting an emoji in half", () => {
  function excerpt(output) {
    const history = { messages: [{ type: "shell", status: "exited", command: "node --test", exit: 1, output: { output } }] }
    return evidence(history).lastFailedTest.output
  }
  const header = "not ok 1 - check balance"
  const fragment = (header + "\n").padEnd(65_536, "a")
  assert.equal(excerpt("example: " + fragment), fragment.slice(-1_800))
  for (const ending of ["!", "!!"]) {
    const result = excerpt(header + "\n" + "🙂".repeat(1_000) + ending)
    assert.ok(result.startsWith(header))
    assert.ok(result.endsWith(ending))
    assert.ok(result.length <= 1_800)
    assert.doesNotMatch(result, /[\uD800-\uDFFF]/u)
  }
})
