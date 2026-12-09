import test from "node:test"
import assert from "node:assert/strict"
import { watchReadLoops } from "../read-loop.js"
import plugin from "../tui.js"

function fixture(observe = watchReadLoops()) {
  let callID = 0
  const emit = (type, data = {}) => observe({ type, data: { sessionID: "a", ...data } })
  const tool = (name, input, options = {}) => {
    const fields = { sessionID: options.sessionID ?? "a", assistantMessageID: "msg", id: String(++callID) }
    emit("session.tool.input.started", { ...fields, name })
    emit("session.tool.called", { ...fields, input })
    emit(options.failed ? "session.tool.failed" : "session.tool.success", {
      ...fields, content: [{ type: "text", text: options.output ?? `Read file ${input.path}` }],
    })
  }
  const compact = (sessionID = "a", reason = "auto") => emit("session.compaction.ended", { sessionID, reason })
  const cycle = (paths = ["a.js", "b.js", "c.js"], sessionID = "a") => {
    for (const path of paths) tool("read", { path }, { sessionID })
    return compact(sessionID)
  }
  return { emit, tool, compact, cycle }
}

test("alerts once after three cycles with the same successfully read files", () => {
  const { cycle, emit } = fixture()
  assert.equal(cycle(), undefined)
  assert.equal(cycle(), undefined)
  assert.deepEqual(cycle(), { sessionID: "a", files: 3, cycles: 3 })
  assert.equal(cycle(), undefined)
  emit("session.execution.succeeded")
  assert.equal(cycle(), undefined)
  assert.equal(cycle(), undefined)
  assert.equal(cycle()?.files, 3)
})

test("uses the intersection of three cycles and separates concurrent sessions", () => {
  const { cycle } = fixture()
  assert.equal(cycle(["x.js", "a.js", "b.js"]), undefined)
  assert.equal(cycle(["u.js", "a.js", "b.js"], "b"), undefined)
  assert.equal(cycle(["y.js", "a.js", "b.js"]), undefined)
  assert.equal(cycle(["z.js", "a.js", "b.js"], "b"), undefined)
  assert.deepEqual(cycle(["z.js", "a.js", "b.js"]), { sessionID: "a", files: 2, cycles: 3 })
})

test("a successful write, changed files, or manual compaction breaks the streak", () => {
  for (const reset of [
    ({ tool }) => tool("write", { path: "result.txt" }),
    ({ emit }) => emit("session.step.ended", { files: ["result.txt"] }),
    ({ compact }) => compact("a", "manual"),
  ]) {
    const events = fixture()
    events.cycle()
    events.cycle()
    reset(events)
    assert.equal(events.cycle(), undefined)
    assert.equal(events.cycle(), undefined)
    assert.equal(events.cycle()?.files, 3)
  }
})

test("skips failed reads, directory listings, explicit ranges, and a lone repeated file", () => {
  const { compact, tool } = fixture()
  for (let index = 0; index < 4; index++) {
    tool("read", { path: "missing.js" }, { failed: true })
    tool("read", { path: "src" }, { output: "Read directory src" })
    tool("read", { path: "range.js", offset: index * 10 + 1, limit: 10 })
    tool("read", { path: "common.js" })
    tool("read", { path: `unique-${index}.js` })
    assert.equal(compact(), undefined)
  }
})

test("normalizes Windows drive paths across casing and separator changes", () => {
  const { cycle } = fixture()
  cycle(["C:\\Project\\a.js", "C:\\Project\\b.js"])
  cycle(["c:/project/a.js", "c:/project/b.js"])
  assert.equal(cycle(["C:/Project/./a.js", "c:\\project\\b.js"])?.files, 2)
})

test("the TUI entrypoint shows a warning and cleans up its subscription", () => {
  let listen
  let disposed = false
  const toasts = []
  const cleanup = plugin.setup({
    data: { listen(listener) { listen = listener; return () => { disposed = true } } },
    ui: { toast: { show: (options) => toasts.push(options) } },
  })
  const { cycle } = fixture((event) => listen({ details: event }))
  cycle()
  cycle()
  assert.equal(toasts.length, 0)
  cycle()
  cycle()
  assert.equal(toasts.length, 1)
  assert.equal(toasts[0].sessionID, "a")
  assert.match(toasts[0].message, /Reread 3 files across 3 auto-compactions/)
  cleanup()
  assert.equal(disposed, true)
})
