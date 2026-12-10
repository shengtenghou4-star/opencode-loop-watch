import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const cli = fileURLToPath(new URL("../run-watch.js", import.meta.url))
const example = new URL("../examples/bench/suite.json", import.meta.url)
const fixture = fileURLToPath(new URL("../examples/bench/fixture", import.meta.url))
const entry = fileURLToPath(new URL("../examples/bench/scripted-agent.js", import.meta.url))
const checker = fileURLToPath(new URL("../examples/bench/verify.js", import.meta.url))

function run(path, ...args) {
  return spawnSync(process.execPath, [cli, "bench", path, ...args], { encoding: "utf8", timeout: 30_000, windowsHide: true })
}

async function temp(t) {
  const path = await mkdtemp(join(tmpdir(), "loop-watch-test-"))
  t.after(() => rm(path, { recursive: true, force: true }))
  return path
}

test("the packaged benchmark demo verifies artifacts, repeats pairs, and retains traces only on request", async (t) => {
  const directory = await temp(t)
  const response = run(fileURLToPath(example), "--format", "json", "--artifacts", directory, "--fail-on-regression")
  assert.equal(response.status, 0, response.stderr)
  const report = JSON.parse(response.stdout)
  assert.equal(report.summary.pairedAttempts, 4)
  assert.equal(report.summary.improved, 2)
  assert.equal(report.summary.baseline.passed, 2)
  assert.equal(report.summary.candidate.passed, 4)
  assert.equal(report.pairs[0].baseline.diagnostics.findings[0].kind, "repeated-file-reads")
  assert.deepEqual((await readdir(fixture)).sort(), ["input.json", "notes.txt"])
  const retained = join(directory, report.artifactFolder, report.pairs[0].baseline.artifacts)
  assert.match(await readFile(join(retained, "agent.jsonl"), "utf8"), /Read file/)
  assert.ok(!response.stdout.includes("Read file"))
})

test("the regression gate distinguishes wrong output from an inconclusive verifier", async (t) => {
  const directory = await temp(t)
  const suitePath = join(directory, "suite.json")
  const base = JSON.parse(await readFile(example, "utf8"))
  const variants = {
    baseline: { agent: "opencode", label: "Solved", argv: [process.execPath, entry, "candidate", "{{prompt}}"] },
    candidate: { agent: "opencode", label: "Stalled", argv: [process.execPath, entry, "baseline", "{{prompt}}"] },
  }
  const task = { id: "sum", fixture, prompt: "sum", verify: [process.execPath, checker, "9"] }
  const suite = { ...base, repeat: 1, tasks: [task], variants }
  await writeFile(suitePath, JSON.stringify(suite))
  const regression = run(suitePath, "--format", "json", "--fail-on-regression")
  assert.equal(regression.status, 2, regression.stderr)
  assert.equal(JSON.parse(regression.stdout).pairs[0].outcome, "regressed")

  const brokenCheck = { ...task, id: "broken", verify: [process.execPath, "-e", "process.exit(2)"] }
  await writeFile(suitePath, JSON.stringify({ ...suite, tasks: [task, brokenCheck] }))
  const mixed = run(suitePath, "--format", "json", "--fail-on-regression")
  assert.equal(mixed.status, 2, mixed.stderr)
  assert.equal(JSON.parse(mixed.stdout).summary.inconclusive, 1)

  suite.tasks = [brokenCheck]
  await writeFile(suitePath, JSON.stringify(suite))
  const invalid = run(suitePath, "--format", "json", "--fail-on-regression")
  assert.equal(invalid.status, 1, invalid.stderr)
  assert.equal(JSON.parse(invalid.stdout).summary.inconclusive, 1)
})

test("a timed-out agent is stopped and can be distinguished from a verification failure", async (t) => {
  const directory = await temp(t)
  const suitePath = join(directory, "suite.json")
  const task = { id: "sum", fixture, prompt: "sum", verify: [process.execPath, checker, "9"] }
  const hang = "console.log('{\"type\":\"step_start\"}');setInterval(() => {}, 1000)"
  await writeFile(suitePath, JSON.stringify({ version: 1, name: "timeout test", timeoutMs: 1500, tasks: [task], variants: {
    baseline: { label: "Working", agent: "opencode", argv: [process.execPath, entry, "candidate", "{{prompt}}"] },
    candidate: { label: "Timed out", agent: "opencode", argv: [process.execPath, "-e", hang] },
  } }))
  const result = run(suitePath, "--format", "json", "--fail-on-regression")
  assert.equal(result.status, 2, result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.summary.candidate.timeouts, 1)
  assert.equal(report.pairs[0].candidate.agent.status, "timed-out")
  assert.equal(report.pairs[0].candidate.check.verdict, "failed")
})
