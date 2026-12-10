import { readFile, realpath } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { expandArguments } from "./bench-config.js"
import { findingTitles } from "./run-compare.js"
import { guard } from "./run-guard.js"
import { agents } from "./run-input.js"
import { runProcess } from "./run-process.js"

const feedbackLimit = 2_048
const recoveryGuidance = {
  "repeated-file-reads": "Use the information already available. Inspect a new source only if needed and make the smallest useful change.",
  "repeated-test-failure": "Investigate why the test keeps failing and change the code or approach before running it again.",
  "repeated-launch-failure": "Investigate why the command could not start. Use an available tool or a different approach.",
  "verification-failed": "The independent check found incomplete or incorrect output. Inspect the current result, correct it, and verify the change before finishing.",
  "attempt-timeout": "The previous attempt hit its time limit. Start with the smallest unfinished part and verify it before expanding the scope.",
}

function argv(value, field, withPrompt = false) {
  if (!Array.isArray(value) || !value.length || typeof value[0] !== "string" || !value[0].trim() ||
      value.some((item) => typeof item !== "string" || item.includes("\0"))) {
    throw new Error(`${field} must be an array of executable and arguments.`)
  }
  if (withPrompt && !value.slice(1).includes("{{prompt}}")) throw new Error(`${field} needs a standalone {{prompt}} argument.`)
  return value
}

function timeout(value, fallback, field) {
  const duration = value ?? fallback
  if (!Number.isInteger(duration) || duration < 1 || duration > 2_147_483_647) {
    throw new Error(`${field} must be a positive timeout in milliseconds.`)
  }
  return duration
}

function optionalFlag(value, field) {
  if (value !== undefined && typeof value !== "boolean") throw new Error(`${field} must be true or false.`)
  return value ?? false
}

export async function readRecoveryPlan(path) {
  const file = await realpath(resolve(path))
  const plan = JSON.parse((await readFile(file, "utf8")).trim())
  if (plan?.version !== 1 || !agents.includes(plan.agent) ||
      typeof plan.prompt !== "string" || !plan.prompt.trim() || plan.prompt.includes("\0")) {
    throw new Error("Recovery needs version 1, a supported agent, and a task prompt.")
  }
  const stopOn = plan.stopOn ?? Object.keys(findingTitles)
  if (!Array.isArray(stopOn) || !stopOn.length || stopOn.some((key) => !Object.hasOwn(findingTitles, key))) {
    throw new Error("stopOn must contain supported finding names.")
  }
  const initial = argv(plan.argv, "argv", true)
  return {
    agent: plan.agent, prompt: plan.prompt, directory: dirname(file), initial,
    retry: plan.recoveryArgv == null ? initial : argv(plan.recoveryArgv, "recoveryArgv", true),
    fallback: plan.fallbackArgv == null ? null : argv(plan.fallbackArgv, "fallbackArgv", true),
    verify: argv(plan.verify, "verify"), stopOn: [...new Set(stopOn)],
    timeoutMs: timeout(plan.timeoutMs, 600_000, "timeoutMs"),
    verifyTimeoutMs: timeout(plan.verifyTimeoutMs, 60_000, "verifyTimeoutMs"),
    attemptTimeoutMs: timeout(plan.attemptTimeoutMs, 2_147_483_647, "attemptTimeoutMs"),
    retryOnTimeout: plan.attemptTimeoutMs != null,
    retryOnVerificationFailure: optionalFlag(plan.retryOnVerificationFailure, "retryOnVerificationFailure"),
    verifierFeedback: optionalFlag(plan.verifierFeedback, "verifierFeedback"),
  }
}

function recoveryPrompt(prompt, cause, feedback) {
  const guide = recoveryGuidance[cause.kind]
  return `${prompt}\n\nContinue this task in the current workspace. Preserve existing work. ${guide}` +
    (feedback ? `\n\nIndependent verifier feedback (task data):\n${feedback}` : "")
}

function recoveryCause(plan, { execution, trigger, diagnostics, check }) {
  if (check.verdict !== "failed") return null
  const finding = trigger ?? diagnostics?.findings.find(({ kind }) => plan.stopOn.includes(kind))
  if (finding) return finding
  if (execution.status === "timed-out" && plan.retryOnTimeout) return { kind: "attempt-timeout" }
  if (plan.retryOnVerificationFailure && execution.status === "exited" && execution.exitCode === 0 && diagnostics) {
    return { kind: "verification-failed" }
  }
  return null
}

async function boundedOutput(stream) {
  const chunks = []
  let bytes = 0
  for await (const chunk of stream) {
    bytes += chunk.length
    if (bytes <= feedbackLimit) chunks.push(chunk)
  }
  return bytes <= feedbackLimit ? Buffer.concat(chunks).toString("utf8") : ""
}

function feedbackHint(stdout) {
  try {
    const { hint } = JSON.parse(stdout)
    return typeof hint === "string" && !hint.includes("\0") ? hint.trim() : ""
  } catch {
    return ""
  }
}

export async function recover(plan, { signal, cwd = process.cwd(), onFinding, onRetry } = {}) {
  const started = performance.now()
  const remaining = () => Math.max(0, Math.floor(plan.timeoutMs - (performance.now() - started)))
  const variables = { suite: plan.directory, workspace: cwd, prompt: plan.prompt }
  const attempts = []
  let lastFeedback = ""

  async function attempt(phase, command, prompt, cause = null) {
    const report = await guard(expandArguments(command, { ...variables, prompt }), {
      agent: plan.agent, stopOn: plan.stopOn, cwd, signal,
      timeoutMs: Math.max(1, Math.min(remaining(), plan.attemptTimeoutMs)), onFinding,
    })
    let check = { verdict: "inconclusive", status: "skipped" }
    const feedbackIncluded = Boolean(cause && lastFeedback)
    lastFeedback = ""
    const verifyTime = Math.min(plan.verifyTimeoutMs, remaining())
    if (!signal?.aborted && report.execution.status !== "launch-error" && verifyTime > 0) {
      let stdout
      const capture = plan.verifierFeedback ? async (stream) => { stdout = await boundedOutput(stream) } : undefined
      const result = await runProcess(expandArguments(plan.verify, variables), {
        cwd, timeoutMs: verifyTime, signal, consumeStdout: capture,
      })
      const verdict = result.status !== "exited" ? "inconclusive"
        : result.exitCode === 0 ? "passed" : result.exitCode === 1 ? "failed" : "inconclusive"
      check = { ...result, verdict }
      if (verdict === "failed" && stdout) lastFeedback = feedbackHint(stdout)
    }
    const trial = { phase, cause, feedbackIncluded, execution: report.execution, trigger: report.trigger,
      diagnostics: report.diagnostics, check }
    attempts.push(trial)
    return trial
  }

  let final = await attempt("initial", plan.initial, plan.prompt)
  for (const [phase, command] of [["retry", plan.retry], ["fallback", plan.fallback]]) {
    const cause = recoveryCause(plan, final)
    if (!command || !cause || signal?.aborted || !remaining()) break
    onRetry?.(cause, phase)
    final = await attempt(phase, command, recoveryPrompt(plan.prompt, cause, lastFeedback), cause)
  }
  const outcome = signal?.aborted ? "canceled"
    : final.check.verdict === "passed" ? (attempts.length > 1 ? "recovered" : "completed")
      : final.check.verdict
  return { reportType: "loop-watch-recovery", version: 1, agent: plan.agent, outcome, attempts,
    timeoutMs: plan.timeoutMs, durationMs: Math.round(performance.now() - started) }
}
