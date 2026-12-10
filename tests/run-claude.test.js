import assert from "node:assert/strict"
import test from "node:test"
import { createRunDiagnostics } from "../run-diagnostics.js"

const call = (id, name, input) => ({ type: "tool_use", id, name, input })
const answer = (id, content, is_error) => ({ type: "tool_result", tool_use_id: id, content, is_error })
const assistant = (...content) => ({ type: "assistant", message: { content } })
const user = (content, tool_use_result) => ({ type: "user", message: { content }, tool_use_result })
const textFile = (content) => ({ type: "text", file: { content } })

test("matches out-of-order Claude Code reads by ID and ignores repeated results", () => {
  const watcher = createRunDiagnostics("claude")
  for (let round = 0; round < 3; round++) {
    const a = `read-a-${round}`
    const b = `read-b-${round}`
    const calls = assistant(call(a, "Read", { file_path: "a.txt" }), call(b, "Read", { file_path: "b.txt" }))
    const resultA = user([answer(a, "1\tA")], textFile("A"))
    watcher.observe(calls)
    watcher.observe(user([answer(b, "1\tB")], textFile("B")), round * 3 + 2)
    watcher.observe(resultA, round * 3 + 3)
    watcher.observe(calls)
    watcher.observe(resultA)
  }
  assert.equal(watcher.report().activity.fileReads, 6)
  assert.deepEqual(watcher.report().findings, [{ kind: "repeated-file-reads", line: 9, files: 2, runs: 3 }])
})

test("ignores partial streams, child-agent reads, and paginated reads", () => {
  const watcher = createRunDiagnostics("claude")
  const callEvent = assistant(call("sub-read", "Read", { file_path: "a.txt" }))
  const result = user([answer("sub-read", "A")], textFile("A"))
  watcher.observe({ ...callEvent, type: "stream_event" })
  watcher.observe(result)
  watcher.observe({ ...callEvent, parent_tool_use_id: "child" })
  watcher.observe({ ...result, parent_tool_use_id: "child" })
  watcher.observe(assistant(call("page-read", "Read", { file_path: "a.txt", limit: 5 })))
  watcher.observe(user([answer("page-read", "A")], textFile("A")))
  assert.equal(watcher.report().activity.fileReads, 0)
})

test("counts explicit failed Bash tests without treating a denied launch as a test failure", () => {
  const watcher = createRunDiagnostics("claude")
  for (let number = 0; number < 4; number++) {
    const id = `test-${number}`
    const output = number === 0 ? "Permission denied" : `Exit code 1\n✖ repeated test (${number}.1ms)\nExpected two`
    watcher.observe(assistant(call(id, "Bash", { command: "node --test test.cjs" })))
    watcher.observe(user([answer(id, output, true)]), number + 3)
  }
  assert.equal(watcher.report().activity.commands, 4)
  assert.equal(watcher.report().activity.failedTests, 3)
  assert.deepEqual(watcher.report().findings, [{ kind: "repeated-test-failure", line: 6, runner: "node --test", runs: 3, exitCode: 1 }])
})

test("retains the order of batched results, using successful edits to reset stale findings", () => {
  const watcher = createRunDiagnostics("claude")
  const shell = (id) => call(id, "Bash", { command: "npm test" })
  const error = (id) => answer(id, "Exit code 1\nsame assertion", true)
  watcher.observe(assistant(shell("test-a"), shell("test-b"), call("edit", "Edit", {}), shell("test-c")))
  watcher.observe(user([error("test-a"), error("test-b"), answer("edit", "Updated", false), error("test-c")]), 6)
  assert.equal(watcher.report().activity.fileChanges, 1)
  assert.equal(watcher.report().activity.failedTests, 3)
  assert.deepEqual(watcher.report().findings, [])
})

test("derives usage from final Claude Code results rather than counting partial events twice", () => {
  const watcher = createRunDiagnostics("claude")
  const usage = { input_tokens: 700, cache_creation_input_tokens: 210, cache_read_input_tokens: 140, output_tokens: 140 }
  watcher.observe({ type: "assistant", message: { content: [], usage } })
  watcher.observe({ type: "result", subtype: "success", is_error: false, usage })
  assert.equal(watcher.report().status, "completed")
  assert.deepEqual(watcher.report().usage, { input: 1050, output: 140, cachedInput: 140 })
})
