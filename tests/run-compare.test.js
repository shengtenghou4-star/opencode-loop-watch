import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { compareRuns } from "../run-compare.js"

const cli = fileURLToPath(new URL("../run-watch.js", import.meta.url))
const labels = { baseline: "Baseline", candidate: "Candidate" }
const checks = { baseline: null, candidate: null }

function report(overrides) {
  return {
    agent: "opencode", status: "model-stopped",
    activity: { fileReads: 0, fileChanges: 0, commands: 0, failedTests: 0, launchFailures: 0 },
    findings: [],
    ...overrides,
  }
}

test("compares same-agent counts and preserves trace evidence separately", () => {
  const baseline = report({ usage: { input: 100, output: 10, cachedInput: 5 }, findings: [{ kind: "repeated-file-reads", line: 31 }] })
  const candidate = report({ usage: { input: 65, output: 9, cachedInput: 0 } })
  const delta = compareRuns(baseline, candidate, labels, checks)
  assert.deepEqual(delta.metrics.find((row) => row.label === "Observed input tokens"), {
    label: "Observed input tokens", baseline: 100, candidate: 65, delta: -35,
  })
  assert.deepEqual(delta.findings[0].baseline, [31])
  assert.deepEqual(delta.findings[0].candidate, [])
  assert.equal(delta.regression.detected, false)
})

test("marks a new finding, explicit run error, or failed external check as a regression", () => {
  const newFinding = report({ findings: [{ kind: "repeated-test-failure", line: 8 }] })
  assert.deepEqual(compareRuns(report(), newFinding, labels, checks).regression.increasedFindings, ["repeated-test-failure"])
  assert.equal(compareRuns(report(), report({ status: "failed" }), labels, checks).regression.runFailed, true)
  const gate = compareRuns(report(), report(), labels, { baseline: "passed", candidate: "failed" })
  assert.equal(gate.regression.checkRegressed, true)
  assert.equal(gate.regression.detected, true)
})

test("shows unavailable measurements as missing and avoids deltas across different agents", () => {
  const candidate = report({ agent: "codex", usage: { input: 12, output: 4, cachedInput: 0 } })
  const delta = compareRuns(report(), candidate, labels, checks)
  assert.equal(delta.sameAgent, false)
  assert.ok(delta.metrics.every((row) => row.delta === null))
  assert.equal(delta.metrics.find((row) => row.label === "Observed input tokens").baseline, null)
})

test("compare CLI reads published JSON reports, emits HTML safely, and gates regressions", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "loop-watch-compare-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const baseline = join(dir, "baseline.json")
  const candidate = join(dir, "candidate.json")
  await writeFile(baseline, JSON.stringify(report()))
  await writeFile(candidate, JSON.stringify(report({ findings: [{ kind: "repeated-launch-failure", line: 10 }] })))
  const result = spawnSync(process.execPath, [cli, "compare", baseline, candidate, "--format", "html",
    "--candidate-label", "<candidate>", "--note", "only <settings> changed", "--fail-on-regression"], { encoding: "utf8" })
  assert.equal(result.status, 2, result.stderr)
  assert.match(result.stdout, /&lt;candidate&gt;/)
  assert.match(result.stdout, /only &lt;settings&gt; changed/)
  assert.match(result.stdout, /Line 10/)
  assert.doesNotMatch(result.stdout, /<candidate>/)
  await writeFile(candidate, '{"agent":"codex"}')
  const invalid = spawnSync(process.execPath, [cli, "compare", baseline, candidate], { encoding: "utf8" })
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /Invalid Loop Watch run report/)
})
