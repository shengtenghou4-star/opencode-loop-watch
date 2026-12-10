import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const cli = fileURLToPath(new URL("../run-watch.js", import.meta.url))
const agent = fileURLToPath(new URL("../examples/recover/scripted-agent.js", import.meta.url))
const verifier = fileURLToPath(new URL("../examples/recover/verify.js", import.meta.url))

async function run(t, mode, verify = [process.execPath, verifier], existingAnswer = false) {
  const workspace = await mkdtemp(join(tmpdir(), "loop-watch-recover-test-"))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const plan = join(workspace, "plan.json")
  await writeFile(plan, JSON.stringify({
    version: 1, agent: "opencode", prompt: "Write the verified answer.",
    argv: [process.execPath, agent, "{{prompt}}", mode], verify, timeoutMs: 8_000, verifyTimeoutMs: 2_000,
  }))
  if (existingAnswer) await writeFile(join(workspace, "answer.json"), '{"sum":9}\n')
  const result = spawnSync(process.execPath, [cli, "recover", plan, "--format", "json"], {
    cwd: workspace, encoding: "utf8", timeout: 12_000,
  })
  return { result, report: JSON.parse(result.stdout), workspace }
}

test("recover preserves the workspace and verifies a fresh attempt", async (t) => {
  const { result, report, workspace } = await run(t, "recoverable")
  assert.equal(result.status, 0, result.stderr)
  assert.equal(report.outcome, "recovered")
  assert.deepEqual(report.attempts.map((attempt) => attempt.check.verdict), ["failed", "passed"])
  assert.equal(report.attempts[0].trigger.kind, "repeated-file-reads")
  assert.equal(await readFile(join(workspace, "checkpoint.txt"), "utf8"), "Inputs validated\n")
  assert.equal(JSON.parse(await readFile(join(workspace, "answer.json"), "utf8")).sum, 9)
  assert.doesNotMatch(result.stdout, /Write the verified answer/)
})

test("recover retries only once and skips the retry when verification cannot run or already passes", async (t) => {
  const stalled = await run(t, "always-stall")
  assert.equal(stalled.result.status, 2)
  assert.equal(stalled.report.outcome, "failed")
  assert.equal(stalled.report.attempts.length, 2)

  const broken = await run(t, "recoverable", [process.execPath, "-e", "process.exit(2)"])
  assert.equal(broken.result.status, 1)
  assert.equal(broken.report.outcome, "inconclusive")
  assert.equal(broken.report.attempts.length, 1)

  const accepted = await run(t, "always-stall", undefined, true)
  assert.equal(accepted.result.status, 0)
  assert.equal(accepted.report.outcome, "completed")
  assert.equal(accepted.report.attempts.length, 1)
  assert.equal(accepted.report.attempts[0].trigger.kind, "repeated-file-reads")
  assert.equal(accepted.report.attempts[0].check.verdict, "passed")
})
