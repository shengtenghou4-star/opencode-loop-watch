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

async function run(t, mode, verify = [process.execPath, verifier], existingAnswer = false, options = {}) {
  const workspace = await mkdtemp(join(tmpdir(), "loop-watch-recover-test-"))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const plan = join(workspace, "plan.json")
  await writeFile(plan, JSON.stringify({
    version: 1, agent: "opencode", prompt: "Write the verified answer.",
    argv: [process.execPath, agent, "{{prompt}}", mode], verify, timeoutMs: 8_000, verifyTimeoutMs: 2_000, ...options,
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

test("a clean exit with incorrect output can retry using bounded verifier feedback", async (t) => {
  const verify = [process.execPath, "-e", `
    if (!require("node:fs").existsSync("answer.json")) {
      console.log(JSON.stringify({ hint: "Verified checkpoint hint" }))
      process.exitCode = 1
    }`]
  const { result, report } = await run(t, "needs-hint", verify, false, {
    retryOnVerificationFailure: true, verifierFeedback: true,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(report.outcome, "recovered")
  assert.equal(report.attempts[0].trigger, null)
  assert.equal(report.attempts[1].cause.kind, "verification-failed")
  assert.equal(report.attempts[1].feedbackIncluded, true)
  assert.doesNotMatch(result.stdout, /Verified checkpoint hint/)
})

test("alternate configuration runs once after a repeated failed retry", async (t) => {
  const { result, report } = await run(t, "always-stall", undefined, false, {
    fallbackArgv: [process.execPath, agent, "{{prompt}}", "clean"],
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(report.outcome, "recovered")
  assert.deepEqual(report.attempts.map(({ phase, check }) => [phase, check.verdict]),
    [["initial", "failed"], ["retry", "failed"], ["fallback", "passed"]])
})

test("an attempt limit leaves time to verify and restart a silent agent", async (t) => {
  const { result, report } = await run(t, "silent", undefined, false, { attemptTimeoutMs: 1_500 })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(report.attempts[0].execution.status, "timed-out")
  assert.equal(report.attempts[1].cause.kind, "attempt-timeout")
  assert.equal(report.attempts[1].check.verdict, "passed")
})

test("an idle attempt is independently checked before a bounded retry", async (t) => {
  const idle = { idleTimeoutMs: 800, idleStartupTimeoutMs: 3_500, verifyReserveMs: 1_500 }
  const stalled = await run(t, "silent", undefined, false, idle)
  assert.equal(stalled.result.status, 0, stalled.result.stderr)
  assert.equal(stalled.report.outcome, "recovered")
  assert.equal(stalled.report.attempts[0].execution.status, "idle-timed-out")
  assert.equal(stalled.report.attempts[0].execution.inactivity.events, 1)
  assert.equal(stalled.report.attempts[0].check.verdict, "failed")
  assert.equal(stalled.report.attempts[1].cause.kind, "idle-timeout")
  assert.equal(stalled.report.attempts[1].check.verdict, "passed")
  assert.equal(await readFile(join(stalled.workspace, "checkpoint.txt"), "utf8"), "Inputs validated\n")

  const accepted = await run(t, "silent", undefined, true, idle)
  assert.equal(accepted.result.status, 0, accepted.result.stderr)
  assert.equal(accepted.report.attempts.length, 1)
  assert.equal(accepted.report.attempts[0].execution.status, "idle-timed-out")
  assert.equal(accepted.report.attempts[0].check.verdict, "passed")
})

test("OpenCode recovery continues the first observed session, with a cold fallback if needed", async (t) => {
  const argv = [process.execPath, "-e", `
    require("node:fs").writeFileSync("checkpoint.txt", "Inputs validated\\n")
    for (const sessionID of ["--bad", "ses_root-1", "ses_nested-2"]) {
      console.log(JSON.stringify({ type: "step_start", sessionID }))
    }
    process.stdin.resume()
    setInterval(() => {}, 1000)
  `, "--", "{{prompt}}"]
  const resume = [process.execPath, "-e", `
    if (process.argv[1] !== "ses_root-1" || process.argv[2].includes("Write the verified answer.")) process.exit(9)
    require("node:fs").writeFileSync("answer.json", '{"sum":9}')
  `, "--", "{{session}}", "{{prompt}}"]
  const config = { argv, resumeArgv: resume, idleTimeoutMs: 750, idleStartupTimeoutMs: 3500, verifyReserveMs: 1500 }
  const continued = await run(t, "unused", undefined, false, config)
  assert.equal(continued.result.status, 0, continued.result.stderr)
  assert.equal(continued.report.attempts[1].continuedSession, true)
  assert.equal(continued.report.attempts[1].check.verdict, "passed")
  assert.doesNotMatch(continued.result.stdout, /ses_root-1/)

  const fallback = await run(t, "unused", undefined, false, {
    ...config, resumeArgv: [process.execPath, "-e", "process.exit(9)", "--", "{{session}}", "{{prompt}}"],
    fallbackArgv: [process.execPath, agent, "{{prompt}}", "clean"],
  })
  assert.equal(fallback.result.status, 0, fallback.result.stderr)
  assert.deepEqual(fallback.report.attempts.map(({ phase }) => phase), ["initial", "retry", "fallback"])
  assert.equal(fallback.report.attempts[1].continuedSession, true)
  assert.equal(fallback.report.attempts[2].check.verdict, "passed")
})

test("advancing model progress keeps a quiet agent alive through a long generation", async (t) => {
  const script = `
    const fs = require("node:fs")
    let processed = 0
    const timer = setInterval(() => {
      console.log(JSON.stringify({ type: "loop-watch.model-progress", processed: ++processed }))
      if (processed === 7) {
        fs.writeFileSync("checkpoint.txt", "Inputs validated\\n")
        fs.writeFileSync("answer.json", '{"sum":9}')
        clearInterval(timer)
      }
    }, 150)
  `
  const { result, report } = await run(t, "unused", undefined, false, {
    argv: [process.execPath, "-e", script, "--", "{{prompt}}"],
    idleTimeoutMs: 500, modelProgress: true,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(report.attempts[0].execution.status, "exited")
  assert.equal(report.attempts[0].execution.inactivity.modelProgressEvents, 7)
  assert.equal(report.attempts.length, 1)
})

test("a repeated progress count cannot hide a silent model stream from recovery", async (t) => {
  const script = `
    require("node:fs").writeFileSync("checkpoint.txt", "Inputs validated\\n")
    console.log(JSON.stringify({ type: "loop-watch.model-progress", processed: 4 }))
    setInterval(() => {
      console.log(JSON.stringify({ type: "loop-watch.model-progress", processed: 4 }))
      console.log(JSON.stringify({ type: "loop-watch.model-progress", processed: 3 }))
    }, 80)
  `
  const { result, report } = await run(t, "unused", undefined, false, {
    argv: [process.execPath, "-e", script, "--", "{{prompt}}"],
    recoveryArgv: [process.execPath, "-e", 'require("node:fs").writeFileSync("answer.json", "{\\"sum\\":9}")', "--", "{{prompt}}"],
    idleTimeoutMs: 600, idleStartupTimeoutMs: 3_000, modelProgress: true, verifyReserveMs: 1_500,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(report.attempts[0].execution.status, "idle-timed-out")
  assert.equal(report.attempts[0].execution.inactivity.modelProgressEvents, 1)
  assert.equal(report.attempts[1].cause.kind, "idle-timeout")
  assert.equal(report.outcome, "recovered")
})

test("a started model reply uses the shorter idle deadline and resumes with its inspection", async (t) => {
  const argv = [process.execPath, "-e", `
    require("node:fs").writeFileSync("checkpoint.txt", "Inputs validated\\n")
    console.log(JSON.stringify({ type: "step_start", sessionID: "ses_original" }))
    const emit = (type, processed, phase) => console.log(JSON.stringify({ type, processed, phase }))
    emit("loop-watch.model-progress", 1, "prefill")
    setTimeout(() => {
      emit("loop-watch.model-progress", 2, "generation")
      setInterval(() => {
        emit("loop-watch.model-progress", 2, "generation")
        emit("loop-watch.model-response-ended", 1)
      }, 100)
    }, 850)
  `, "--", "{{prompt}}"]
  const resumeArgv = [process.execPath, "-e", `
    if (process.argv[1] !== "ses_original" || !process.argv[2].includes("completed tool results")) process.exit(9)
    console.log(JSON.stringify({ type: "loop-watch.model-progress", processed: 1, phase: "generation" }))
    setTimeout(() => require("node:fs").writeFileSync("answer.json", '{"sum":9}'), 850)
  `, "--", "{{session}}", "{{prompt}}"]
  const { result, report } = await run(t, "unused", undefined, false, {
    argv, resumeArgv, idleTimeoutMs: 3_000, modelProgress: true, modelGenerationIdleMs: 550,
  })
  assert.equal(result.status, 0, result.stderr)
  const [initial, retry] = report.attempts
  assert.equal(initial.execution.status, "idle-timed-out")
  assert.equal(initial.execution.inactivity.timeoutSource, "model-generation")
  assert.equal(initial.execution.inactivity.modelGenerationEvents, 1)
  assert.equal(retry.cause.source, "model-generation")
  assert.equal(retry.continuedSession, true)
  assert.equal(retry.execution.status, "exited")
})

test("a completed model stream clears its short timer while the agent uses the result", async (t) => {
  const argv = [process.execPath, "-e", `
    require("node:fs").writeFileSync("checkpoint.txt", "Inputs validated\\n")
    console.log(JSON.stringify({ type: "loop-watch.model-progress", processed: 1, phase: "generation" }))
    console.log(JSON.stringify({ type: "loop-watch.model-response-ended", processed: 1 }))
    setTimeout(() => require("node:fs").writeFileSync("answer.json", '{"sum":9}'), 850)
  `, "--", "{{prompt}}"]
  const { result, report } = await run(t, "unused", undefined, false, {
    argv, idleTimeoutMs: 3_000, modelProgress: true, modelGenerationIdleMs: 550,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(report.attempts[0].execution.status, "exited")
  assert.equal(report.attempts[0].execution.inactivity.events, 1)
  assert.equal(report.attempts.length, 1)
})

test("concrete verifier feedback can continue the session after an incorrect edit", async (t) => {
  const argv = [process.execPath, "-e", `
    if (process.env.LOOP_WATCH_RESUME_EDIT_FIRST !== "0") process.exit(9)
    if (process.env.LOOP_WATCH_PREVIEW_EDITS !== undefined) process.exit(9)
    console.log(JSON.stringify({ type: "step_start", sessionID: "ses_incorrect-edit" }))
  `, "--", "{{prompt}}"]
  const verify = [process.execPath, "-e", `
    if (!require("node:fs").existsSync("answer.json")) {
      console.log(JSON.stringify({ failures: [{ check: "counterexample", observed: 0, expected: -3 }] }))
      process.exitCode = 1
    }`]
  const resumeArgv = [process.execPath, "-e", `
    if (process.env.LOOP_WATCH_RESUME_EDIT_FIRST !== "1") process.exit(9)
    const contract = JSON.parse(process.env.LOOP_WATCH_PREVIEW_EDITS)
    if (!contract.argv[2].includes("counterexample") || contract.timeoutMs !== 2000 ||
        contract.revisionReserveMs !== 800 || contract.deadlineMs <= Date.now()) process.exit(9)
    if (process.argv[1] !== "ses_incorrect-edit" || !process.argv[2].includes("observed 0; expected -3")) process.exit(9)
    console.log(JSON.stringify({ type: "loop-watch.model-progress", processed: 1, phase: "generation" }))
    setTimeout(() => require("node:fs").writeFileSync("answer.json", '{"sum":9}'), 850)
  `, "--", "{{session}}", "{{prompt}}"]
  const { result, report } = await run(t, "unused", verify, false, {
    argv, resumeArgv, retryOnVerificationFailure: true, verifierFeedback: true, resumeOnVerificationFailure: true,
    idleTimeoutMs: 3_000, modelProgress: true, modelGenerationIdleMs: 550, resumeEditFirst: true,
    previewResumedEdits: true, revisionReserveMs: 800,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(report.attempts[0].check.reportedFailures, 1)
  assert.equal(report.attempts[1].continuedSession, true)
  assert.equal(report.attempts[1].feedbackIncluded, true)
  assert.equal(report.attempts[1].execution.status, "exited")
  assert.equal(report.outcome, "recovered")
})

test("run continues the session after an ordinary failed test and preserves verifier arguments", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "loop-watch-run-test-"))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  // Use Node as the executable and this local script as its 'run' entry point.
  await writeFile(join(workspace, "run"), `
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    const args = process.argv.slice(2)
    if (args.includes('--help')) {
      console.log('  --standalone  Run with a private server')
      process.exit(0)
    }
    assert.deepEqual(args.slice(0, 5), ['--format', 'json', '--standalone', '--model', 'fixture/model'])
    const session = 'ses_run-test'
    if (args.includes('--session')) {
      assert.deepEqual(args.slice(5, 8), ['--session', session, '--'])
      assert.match(args.at(-1), /independent check rejected/)
      fs.writeFileSync('answer.txt', 'fixed')
    } else {
      assert.deepEqual(args.slice(5), ['--', 'Fix {{workspace}} & retain context.'])
    }
    console.log(JSON.stringify({ type: 'step_start', sessionID: session }))
  `)
  const verify = `
    require('node:assert/strict').equal(process.argv[1], '{{workspace}} & test')
    const passed = require('node:fs').existsSync('answer.txt')
    console.log(passed ? 'fixture test passed' : 'fixture test failed')
    process.exitCode = passed ? 0 : 1
  `
  const result = spawnSync(process.execPath, [cli, "run", "--opencode", process.execPath, "--format", "json",
    "--model", "fixture/model", "Fix {{workspace}} & retain context.", "--", process.execPath, "-e", verify,
    "--", "{{workspace}} & test"], { cwd: workspace, encoding: "utf8", timeout: 12_000 })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /fixture test failed/)
  assert.match(result.stderr, /Continuing the OpenCode session/)
  assert.match(result.stderr, /fixture test passed/)
  assert.doesNotMatch(result.stdout, /fixture test|ses_run-test/)
  const report = JSON.parse(result.stdout)
  assert.equal(report.outcome, "recovered")
  assert.deepEqual(report.attempts.map(({ check }) => check.verdict), ["failed", "passed"])
  assert.equal(report.attempts[1].continuedSession, true)
})

test("fallback stays in the session only for a new verification failure", async (t) => {
  const resumeArgv = [process.execPath, "-e", `
    const fs = require("node:fs")
    const [session, prompt] = process.argv.slice(1)
    if (session !== "ses_interrupted") process.exit(9)
    if (prompt.includes("observed 1; expected 2")) fs.writeFileSync("answer.json", "2")
    else fs.writeFileSync("answer.json", "1")
  `, "--", "{{session}}", "{{prompt}}"]
  const fallbackArgv = [process.execPath, "-e", `
    require("node:fs").writeFileSync("answer.json", "2")
  `, "--", "{{prompt}}"]

  const scenarios = [
    { label: "changed failure after an interruption continues the session", interrupted: true, newFailure: true },
    { label: "changed failure after verification continues the session", interrupted: false, newFailure: true },
    { label: "duplicate records for a repeated failure use the configured fallback", interrupted: true, newFailure: false },
  ]
  for (const { label, interrupted, newFailure } of scenarios) {
    await t.test(label, async (t) => {
      const argv = [process.execPath, "-e", `
        console.log(JSON.stringify({ type: "step_start", sessionID: "ses_interrupted" }))
        if (${interrupted}) setInterval(() => {}, 1000)
      `, "--", "{{prompt}}"]
      const verify = [process.execPath, "-e", `
        const fs = require("node:fs")
        const answer = fs.existsSync("answer.json") ? Number(fs.readFileSync("answer.json")) : 0
        if (answer !== 2) {
          const failure = { check: "counterexample", observed: ${newFailure} ? answer : 0, expected: 2 }
          const failures = !${newFailure} && answer === 1 ? [failure, failure] : [failure]
          console.log(JSON.stringify({ failures }))
          process.exitCode = 1
        }
      `]
      const { result, report } = await run(t, "unused", verify, false, {
        argv, resumeArgv, fallbackArgv, idleTimeoutMs: 650, retryOnVerificationFailure: true,
        verifierFeedback: true, resumeOnVerificationFailure: true, resumeFallbackOnNewFeedback: true,
      })
      assert.equal(result.status, 0, result.stderr)
      assert.equal(report.attempts[1].continuedSession, true)
      assert.equal(report.attempts[1].check.newFeedback, newFailure)
      assert.equal(Boolean(report.attempts[2].continuedSession), newFailure)
      assert.equal(report.attempts[2].feedbackIncluded, true)
      assert.equal(report.outcome, "recovered")
    })
  }
})

test("a slow start uses its own budget and streamed work refreshes the idle deadline", async (t) => {
  const argv = [process.execPath, "-e", `
    const wait = require("node:timers/promises").setTimeout
    async function work() {
      await wait(800)
      for (let index = 0; index < 5; index++) {
        console.log(JSON.stringify({ type: "text", part: { text: String(index) } }))
        await wait(200)
      }
    }
    work()
  `, "--", "{{prompt}}"]
  const { result, report } = await run(t, "unused", [process.execPath, "-e", "process.exit(0)"], false, {
    argv, idleTimeoutMs: 550, idleStartupTimeoutMs: 4_000,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(report.attempts.length, 1)
  assert.equal(report.attempts[0].execution.status, "exited")
  assert.equal(report.attempts[0].execution.inactivity.events, 5)
  assert.ok(report.attempts[0].execution.inactivity.lastActivityMs > report.idleTimeoutMs)
})

test("unrelated output does not postpone idle recovery or bypass an inconclusive check", async (t) => {
  const argv = [process.execPath, "-e", `
    setInterval(() => {
      console.log("heartbeat")
      console.error("still connected")
      console.log(JSON.stringify({ type: "step_start" }))
      console.log(JSON.stringify({ type: "heartbeat", text: "still connected" }))
    }, 100)
  `, "--", "{{prompt}}"]
  const { result, report } = await run(t, "unused", [process.execPath, "-e", "process.exit(2)"], false, {
    argv, idleTimeoutMs: 500, idleStartupTimeoutMs: 1_250, verifyReserveMs: 1_500,
  })
  assert.equal(result.status, 1)
  assert.equal(report.outcome, "inconclusive")
  assert.equal(report.attempts.length, 1)
  assert.equal(report.attempts[0].execution.status, "idle-timed-out")
  assert.deepEqual(report.attempts[0].execution.inactivity, { events: 0, lastActivityMs: null })
})

test("continuous activity cannot extend the total agent budget", async (t) => {
  const argv = [process.execPath, "-e", `
    setInterval(() => console.log(JSON.stringify({ type: "text", part: { text: "working" } })), 100)
  `, "--", "{{prompt}}"]
  const { result, report } = await run(t, "unused", [process.execPath, "-e", "process.exit(0)"], false, {
    argv, idleTimeoutMs: 700, idleStartupTimeoutMs: 4_000, timeoutMs: 4_000, verifyReserveMs: 1_500,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(report.attempts[0].execution.status, "timed-out")
  assert.ok(report.attempts[0].execution.inactivity.events > 1)
})

test("reserve verifies a correct artifact even when its agent keeps running", async (t) => {
  const { result, report } = await run(t, "late-proof", undefined, false, {
    timeoutMs: 4_000, verifyTimeoutMs: 2_000, verifyReserveMs: 1_500,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(report.outcome, "completed")
  assert.equal(report.attempts.length, 1)
  assert.equal(report.attempts[0].execution.status, "timed-out")
  assert.equal(report.attempts[0].check.verdict, "passed")
})

const liveOptions = { liveVerifyIntervalMs: 100, verifyReserveMs: 1_500 }
const writeFixture = `
  const fs = require("node:fs")
  function write(sum) {
    fs.writeFileSync("answer.json", JSON.stringify({ sum }))
    console.log(JSON.stringify({ type: "tool_use", part: {
      tool: "write", state: { status: "completed", input: { path: "answer.json" } },
    } }))
  }
  async function until(path) {
    while (!fs.existsSync(path)) await require("node:timers/promises").setTimeout(25)
  }
  function hang() { setInterval(() => {}, 60_000) }
`

test("live verification waits for a later edit when the first output is incomplete", async (t) => {
  const argv = [process.execPath, "-e", writeFixture + `
    ;(async () => {
      write(0)
      await until("saw-partial.txt")
      write(9)
      hang()
    })()
  `, "--", "{{prompt}}"]
  const verify = [process.execPath, "-e", `
    const fs = require("node:fs")
    if (JSON.parse(fs.readFileSync("answer.json")).sum !== 9) {
      fs.writeFileSync("saw-partial.txt", "")
      process.exitCode = 1
    }
  `]
  const { result, report } = await run(t, "unused", verify, false, { ...liveOptions, argv })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(report.outcome, "completed")
  assert.deepEqual(report.attempts[0].liveVerification, { checks: 2, stoppedOnPass: true })
  assert.equal(report.attempts[0].execution.status, "stopped")
  assert.equal(report.attempts[0].trigger, null)
  assert.equal(report.attempts[0].check.verdict, "passed")
})

test("a live pass cannot accept an artifact overwritten before shutdown", async (t) => {
  const argv = [process.execPath, "-e", writeFixture + `
    ;(async () => {
      write(9)
      if (process.argv[1].includes("Continue this task")) return
      await until("saw-good.txt")
      write(0)
      fs.writeFileSync("rewritten.txt", "")
      hang()
    })()
  `, "--", "{{prompt}}"]
  const verify = [process.execPath, "-e", writeFixture + `
    ;(async () => {
      const accepted = JSON.parse(fs.readFileSync("answer.json")).sum === 9
      if (accepted && !fs.existsSync("saw-good.txt")) {
        fs.writeFileSync("saw-good.txt", "")
        await until("rewritten.txt")
      }
      process.exitCode = accepted ? 0 : 1
    })()
  `]
  const { result, report } = await run(t, "unused", verify, false, {
    ...liveOptions, argv, retryOnVerificationFailure: true,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(report.outcome, "recovered")
  assert.deepEqual(report.attempts[0].liveVerification, { checks: 1, stoppedOnPass: true })
  assert.equal(report.attempts[1].cause.kind, "verification-failed")
  assert.deepEqual(report.attempts.map(({ check }) => check.verdict), ["failed", "passed"])
})

test("an agent exit cancels its running probe before the final verifier starts", async (t) => {
  const argv = [process.execPath, "-e", writeFixture + `
    write(9)
    until("probe.pid")
  `, "--", "{{prompt}}"]
  const verify = [process.execPath, "-e", writeFixture + `
    if (!fs.existsSync("probe.pid")) {
      fs.writeFileSync("new.pid", String(process.pid))
      fs.renameSync("new.pid", "probe.pid")
      hang()
    } else {
      const pid = Number(fs.readFileSync("probe.pid", "utf8"))
      try {
        process.kill(pid, 0)
        process.exitCode = 1
      } catch (error) {
        process.exitCode = error.code === "ESRCH" ? 0 : 2
      }
    }
  `]
  const { result, report } = await run(t, "unused", verify, false, { ...liveOptions, argv })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(report.attempts[0].execution.status, "exited")
  assert.deepEqual(report.attempts[0].liveVerification, { checks: 1, stoppedOnPass: false })
  assert.equal(report.attempts[0].check.verdict, "passed")
})

test("passes structured observations to recovery without including them in the report", async (t) => {
  const verify = [process.execPath, "-e", `
    if (!require("node:fs").existsSync("answer.json")) {
      console.log(JSON.stringify({ failures: [{ check: "Private fixture check", observed: false, expected: true }] }))
      process.exitCode = 1
    }`]
  const { result, report } = await run(t, "needs-observation", verify, false, {
    retryOnVerificationFailure: true, verifierFeedback: true,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(report.outcome, "recovered")
  assert.equal(report.attempts[0].check.reportedFailures, 1)
  assert.equal(report.attempts[1].feedbackIncluded, true)
  assert.doesNotMatch(result.stdout, /Private fixture check/)
})

test("reports repeated verification evidence before the fallback", async (t) => {
  const verify = [process.execPath, "-e", `
    if (!require("node:fs").existsSync("answer.json")) {
      console.log(JSON.stringify({ failures: [{ check: "Result exists", observed: false, expected: true }] }))
      process.exitCode = 1
    }`]
  const { result, report } = await run(t, "always-stall", verify, false, {
    fallbackArgv: [process.execPath, agent, "{{prompt}}", "clean"], verifierFeedback: true,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(report.attempts[0].check.repeatedFailures, 0)
  assert.equal(report.attempts[1].check.repeatedFailures, 1)
  assert.equal(report.attempts[2].feedbackIncluded, true)
})
