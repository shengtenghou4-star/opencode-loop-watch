import { readFile, realpath } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { expandArguments } from "./bench-config.js"
import { findingTitles } from "./run-compare.js"
import { guard } from "./run-guard.js"
import { agents } from "./run-input.js"
import { runProcess } from "./run-process.js"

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
    verify: argv(plan.verify, "verify"), stopOn: [...new Set(stopOn)],
    timeoutMs: timeout(plan.timeoutMs, 600_000, "timeoutMs"),
    verifyTimeoutMs: timeout(plan.verifyTimeoutMs, 60_000, "verifyTimeoutMs"),
  }
}

function recoveryPrompt(prompt, trigger) {
  const change = {
    "repeated-file-reads": "Avoid reading the same files again. Use what is already present, inspect a new source only if needed, and make the smallest useful change.",
    "repeated-test-failure": "Investigate the cause of the repeated failure and change the code or approach before running the same test again.",
    "repeated-launch-failure": "Investigate why the command could not start. Use an available tool or a different approach before retrying it.",
  }[trigger.kind]
  return `${prompt}\n\nContinue this task in the current workspace. The previous attempt stopped on ${findingTitles[trigger.kind].toLowerCase()}. Preserve existing work. ${change}`
}

export async function recover(plan, { signal, cwd = process.cwd(), onFinding, onRetry } = {}) {
  const started = performance.now()
  const remaining = () => Math.max(0, Math.floor(plan.timeoutMs - (performance.now() - started)))
  const variables = { suite: plan.directory, workspace: cwd, prompt: plan.prompt }
  const attempts = []

  async function attempt(command, prompt) {
    const report = await guard(expandArguments(command, { ...variables, prompt }), {
      agent: plan.agent, stopOn: plan.stopOn, cwd, signal, timeoutMs: Math.max(1, remaining()), onFinding,
    })
    let check = { verdict: "inconclusive", status: "skipped" }
    const verifyTime = Math.min(plan.verifyTimeoutMs, remaining())
    if (!signal?.aborted && report.execution.status !== "launch-error" && verifyTime > 0) {
      const result = await runProcess(expandArguments(plan.verify, variables), { cwd, timeoutMs: verifyTime, signal })
      const verdict = result.status !== "exited" ? "inconclusive"
        : result.exitCode === 0 ? "passed" : result.exitCode === 1 ? "failed" : "inconclusive"
      check = { ...result, verdict }
    }
    const trial = { execution: report.execution, trigger: report.trigger, diagnostics: report.diagnostics, check }
    attempts.push(trial)
    return trial
  }

  const first = await attempt(plan.initial, plan.prompt)
  let final = first
  if (!signal?.aborted && remaining() && first.trigger && first.check.verdict === "failed") {
    onRetry?.(first.trigger)
    final = await attempt(plan.retry, recoveryPrompt(plan.prompt, first.trigger))
  }
  const outcome = signal?.aborted ? "canceled"
    : final.check.verdict === "passed" ? (attempts.length === 2 ? "recovered" : "completed")
      : final.check.verdict
  return { reportType: "loop-watch-recovery", version: 1, agent: plan.agent, outcome, attempts,
    timeoutMs: plan.timeoutMs, durationMs: Math.round(performance.now() - started) }
}
