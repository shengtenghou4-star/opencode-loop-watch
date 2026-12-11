import test from "node:test"
import assert from "node:assert/strict"
import { watchReadLoops } from "../read-loop.js"
import { shellReadPaths } from "../shell-read.js"
import plugin from "../tui.js"

function fixture(observe = watchReadLoops()) {
  let callID = 0
  const emit = (type, data = {}) => observe({ type, data: { sessionID: "a", ...data } })
  const tool = (name, input, options = {}) => {
    const fields = { sessionID: options.sessionID ?? "a", assistantMessageID: "msg", id: String(++callID) }
    emit("session.tool.input.started", { ...fields, name })
    emit("session.tool.called", { ...fields, input })
    emit(options.failed ? "session.tool.failed" : "session.tool.success", {
      ...fields, content: [{ type: "text", text: options.output ?? `Read file ${input.path}` }], metadata: options.metadata,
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

test("correlates equivalent native and literal shell reads across cycles", () => {
  const { cycle, tool, compact } = fixture()
  const metadata = { status: "completed", exit: 0 }
  const files = ["C:\\Project\\a.js", "C:\\Project\\b file.js"]
  assert.equal(cycle(files), undefined)
  tool("shell", { command: "cat a.js 'b file.js'", workdir: "c:/project" }, { metadata })
  assert.equal(compact(), undefined)
  tool("shell", { command: "Get-Content -LiteralPath 'C:/Project/a.js'" }, { metadata })
  tool("shell", { command: "Get-Content -LiteralPath 'C:/Project/b file.js'" }, { metadata })
  assert.deepEqual(compact(), { sessionID: "a", files: 2, cycles: 3 })
})

test("recognizes literal shell paths and excludes commands with additional operations", () => {
  assert.deepEqual(shellReadPaths({ command: "cat ./a.js 'src/b file.js'" }), ["./a.js", "src/b file.js"])
  assert.deepEqual(shellReadPaths({ command: 'Get-Content -LiteralPath "C:\\Project\\a file.js"' }), ["C:\\Project\\a file.js"])
  for (const command of [
    "cat -n a.js", "cat *.js", "cat a.js | head", "cat a.js > out.txt", "cat a.js && npm test",
    "Get-Content -Path a.js", "Get-Content -LiteralPath a.js -TotalCount 5", "cat '$name'",
    "cat 'a'file.js", "cat first.js\ncat second.js",
  ]) {
    assert.deepEqual(shellReadPaths({ command }), [], command)
  }
})

test("failed and detached shell commands do not count as reads", () => {
  const { tool, compact } = fixture()
  for (let cycle = 0; cycle < 4; cycle++) {
    tool("shell", { command: "cat a.js b.js" }, { metadata: { status: "completed", exit: 1 } })
    tool("shell", { command: "cat a.js b.js" }, { metadata: { status: "running", exit: 0 } })
    tool("shell", { command: "cat a.js b.js", background: true }, { metadata: { status: "completed", exit: 0 } })
    tool("shell", { command: 7 }, { failed: true })
    tool("shell", { command: "cat a.js b.js", workdir: 7 }, { failed: true })
    assert.equal(compact(), undefined)
  }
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

function recoveryFixture({ status = "running", interrupted = true } = {}) {
  let command
  let route = { type: "session", sessionID: "original" }
  const calls = []
  const toasts = []
  const dispose = plugin.setup({
    keymap: { layer(factory) { [command] = factory().commands } },
    data: {
      listen() { return () => {} },
      session: { status: () => status, message: { list: () => [{ type: "user" }] } },
    },
    ui: { router: { current: () => route }, toast: { show: (options) => toasts.push(options) } },
    client: {
      session: {
        async interrupt(input) { calls.push(["interrupt", input]); return { interrupted } },
        async prompt(input) { calls.push(["prompt", input]) },
      },
      experimental: { session: { async wait(input) { calls.push(["wait", input]) } } },
    },
  })
  return { command, calls, toasts, dispose, navigate(sessionID) { route = { type: "session", sessionID } } }
}

test("the recovery command interrupts and continues the selected session once", async () => {
  const { command, calls, toasts, dispose, navigate } = recoveryFixture()
  assert.deepEqual(command.slash, { name: "loop-recover" })
  assert.equal(command.palette, true)
  assert.deepEqual(calls, [])
  const first = command.run()
  await command.run()
  navigate("another-tab")
  await first
  assert.deepEqual(calls.slice(0, 2), [
    ["interrupt", { sessionID: "original", resume: false }],
    ["wait", { sessionID: "original" }],
  ])
  assert.equal(calls.length, 3)
  const [method, input] = calls[2]
  assert.equal(method, "prompt")
  assert.equal(input.sessionID, "original")
  assert.equal(input.delivery, "steer")
  assert.match(input.text, /completed tool results/)
  assert.equal(toasts.at(-1).variant, "success")
  dispose()
})

test("the command can continue an idle session and does not send a prompt after an unconfirmed stop", async () => {
  const stopped = recoveryFixture({ interrupted: false })
  await stopped.command.run()
  assert.deepEqual(stopped.calls.map(([method]) => method), ["interrupt"])
  assert.equal(stopped.toasts.at(-1).variant, "warning")
  stopped.dispose()

  const idle = recoveryFixture({ status: "idle" })
  await idle.command.run()
  assert.deepEqual(idle.calls.map(([method]) => method), ["prompt"])
  assert.equal(idle.calls[0][1].sessionID, "original")
  idle.dispose()
})
