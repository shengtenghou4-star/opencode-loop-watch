import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { setTimeout as wait } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const cli = fileURLToPath(new URL("../run-watch.js", import.meta.url))
const demo = fileURLToPath(new URL("../examples/guard/scripted-agent.js", import.meta.url))

function run(flags, command) {
  return spawnSync(process.execPath, [cli, "guard", "--agent", "opencode", ...flags, "--", ...command], {
    encoding: "utf8", timeout: 15_000, windowsHide: true,
  })
}

async function temp(t) {
  const path = await mkdtemp(join(tmpdir(), "loop-watch-guard-test-"))
  t.after(() => rm(path, { recursive: true, force: true }))
  return path
}

test("guard stops only on a selected finding and leaves usable JSONL evidence", async (t) => {
  const trace = join(await temp(t), "agent.jsonl")
  const command = [process.execPath, demo, "loop"]

  const observed = run(["--stop-on", "repeated-test-failure", "--format", "json"], command)
  assert.equal(observed.status, 0, observed.stderr)
  const original = JSON.parse(observed.stdout)
  assert.equal(original.diagnostics.activity.fileReads, 12)
  assert.equal(original.trigger, null)
  assert.match(observed.stderr, /Warning · line 7/)

  const stopped = run(["--stop-on", "repeated-file-reads", "--trace", trace, "--format", "json"], command)
  assert.equal(stopped.status, 2, stopped.stderr)
  const report = JSON.parse(stopped.stdout)
  assert.deepEqual(report.trigger, { kind: "repeated-file-reads", line: 7, files: 2, runs: 3 })
  assert.equal(report.execution.status, "stopped")
  assert.ok(report.diagnostics.activity.fileReads >= 6 && report.diagnostics.activity.fileReads < 12)
  assert.match(stopped.stderr, /Stopping agent · line 7/)
  const raw = await readFile(trace, "utf8")
  assert.match(raw, /Read file/)
  assert.doesNotMatch(stopped.stdout, /Read file input.json/)
  const replay = spawnSync(process.execPath, [cli, "--agent", "opencode", trace, "--format", "json"], { encoding: "utf8" })
  assert.equal(replay.status, 0, replay.stderr)
  assert.deepEqual(JSON.parse(replay.stdout), report.diagnostics)
  const collision = run(["--trace", trace], command)
  assert.equal(collision.status, 1)
  assert.match(collision.stderr, /EEXIST/)
  assert.equal(await readFile(trace, "utf8"), raw)
})

test("guard preserves UTF-8 trace bytes, forwards stderr and passes through the agent exit code", async (t) => {
  const trace = join(await temp(t), "agent.jsonl")
  const raw = 'banner café\r\n{"type":"step_start"}\r\n{"type":"step_finish","part":{"reason":"stop"}}'
  const split = Buffer.from(raw).indexOf(0xc3) + 1
  const command = [
    process.execPath, "-e",
    `const bytes = Buffer.from(${JSON.stringify(raw)});
     process.stdout.write(bytes.subarray(0, ${split}));
     console.error("agent stderr");
     setTimeout(() => { process.stdout.write(bytes.subarray(${split})); process.exitCode = 7 }, 50)`,
  ]
  const result = run(["--trace", trace, "--format", "json"], command)
  assert.equal(result.status, 7, result.stderr)
  assert.match(result.stderr, /^agent stderr\r?\n$/)
  const report = JSON.parse(result.stdout)
  assert.equal(report.diagnostics.activity.events, 2)
  assert.equal(report.diagnostics.ignoredLines, 1)
  assert.deepEqual(await readFile(trace), Buffer.from(raw))
})

test("guard allows clean runs and separates missing trace events from a launch error", () => {
  const clean = run(["--stop-on", "repeated-file-reads", "--format", "html"], [process.execPath, demo])
  assert.equal(clean.status, 0, clean.stderr)
  assert.match(clean.stdout, /Agent exited with code 0/)
  assert.match(clean.stdout, /No monitored patterns detected/)

  const missing = run(["--format", "json"], [process.execPath, "-e", "console.log('not JSONL')"])
  assert.equal(missing.status, 1, missing.stderr)
  assert.equal(JSON.parse(missing.stdout).diagnostics, null)

  const noCommand = run(["--format", "json"], [join(tmpdir(), "loop-watch-missing-executable-for-test")])
  assert.equal(noCommand.status, 127, noCommand.stderr)
  assert.equal(JSON.parse(noCommand.stdout).execution.status, "launch-error")
})

test("the guard timeout ends the command and a child it started", async (t) => {
  const directory = await temp(t)
  const marker = join(directory, "child started")
  const leak = join(directory, "child survived")
  const child = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "");
    setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(leak)}, ""), 2400)`
  const parent = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: "ignore" });
    console.log('{"type":"step_start"}'); setInterval(() => {}, 1000)`
  const result = run(["--timeout-ms", "1500", "--format", "json"], [process.execPath, "-e", parent])
  assert.equal(result.status, 124, result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.execution.status, "timed-out")
  assert.equal(report.trigger, null)
  await stat(marker)
  await wait(2350)
  await assert.rejects(stat(leak), { code: "ENOENT" })
})
