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
  "verification-failed": "The independent check rejected the current result. Identify the faulty behavior, change the code that caused it, and verify the change before finishing.",
  "attempt-timeout": "The previous attempt hit its time limit. Start with the smallest unfinished part and verify it before expanding the scope.",
  "idle-timeout": "The previous attempt stopped emitting work events. Resume from the last completed step. If a tool was interrupted, use a bounded alternative before running it again.",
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
  return normalizeRecoveryPlan(plan, dirname(file))
}

export function normalizeRecoveryPlan(plan, directory) {
  if (plan?.version !== 1 || !agents.includes(plan.agent) ||
      typeof plan.prompt !== "string" || !plan.prompt.trim() || plan.prompt.includes("\0")) {
    throw new Error("Recovery needs version 1, a supported agent, and a task prompt.")
  }
  const stopOn = plan.stopOn ?? Object.keys(findingTitles)
  if (!Array.isArray(stopOn) || !stopOn.length || stopOn.some((key) => !Object.hasOwn(findingTitles, key))) {
    throw new Error("stopOn must contain supported finding names.")
  }
  const initial = argv(plan.argv, "argv", true)
  const resume = plan.resumeArgv == null ? null : argv(plan.resumeArgv, "resumeArgv", true)
  if (resume && (plan.agent !== "opencode" || !resume.slice(1).includes("{{session}}"))) {
    throw new Error("resumeArgv requires OpenCode and a standalone {{session}} argument.")
  }
  const timeoutMs = timeout(plan.timeoutMs, 600_000, "timeoutMs")
  const verifyTimeoutMs = timeout(plan.verifyTimeoutMs, 60_000, "verifyTimeoutMs")
  const verifyReserveMs = plan.verifyReserveMs == null || plan.verifyReserveMs === 0
    ? 0 : timeout(plan.verifyReserveMs, 0, "verifyReserveMs")
  const idleTimeoutMs = plan.idleTimeoutMs == null ? null : timeout(plan.idleTimeoutMs, null, "idleTimeoutMs")
  const modelProgress = optionalFlag(plan.modelProgress, "modelProgress")
  const modelGenerationIdleMs = plan.modelGenerationIdleMs == null
    ? null : timeout(plan.modelGenerationIdleMs, null, "modelGenerationIdleMs")
  const resumeOnVerificationFailure = optionalFlag(plan.resumeOnVerificationFailure, "resumeOnVerificationFailure")
  const resumeFallbackOnNewFeedback = optionalFlag(plan.resumeFallbackOnNewFeedback, "resumeFallbackOnNewFeedback")
  const resumeEditFirst = optionalFlag(plan.resumeEditFirst, "resumeEditFirst")
  const previewResumedEdits = optionalFlag(plan.previewResumedEdits, "previewResumedEdits")
  const revisionReserveMs = plan.revisionReserveMs == null ? 0 : timeout(plan.revisionReserveMs, null, "revisionReserveMs")
  if (idleTimeoutMs === null && plan.idleStartupTimeoutMs != null) {
    throw new Error("idleStartupTimeoutMs requires idleTimeoutMs.")
  }
  if (modelProgress && idleTimeoutMs === null) throw new Error("modelProgress requires idleTimeoutMs.")
  if (modelGenerationIdleMs !== null && (!modelProgress || modelGenerationIdleMs >= idleTimeoutMs)) {
    throw new Error("modelGenerationIdleMs requires modelProgress and must be shorter than idleTimeoutMs.")
  }
  if (resumeOnVerificationFailure && (!resume || plan.retryOnVerificationFailure !== true || plan.verifierFeedback !== true)) {
    throw new Error("resumeOnVerificationFailure requires resumeArgv, retryOnVerificationFailure and verifierFeedback.")
  }
  if (resumeFallbackOnNewFeedback && (!resumeOnVerificationFailure || plan.fallbackArgv == null)) {
    throw new Error("resumeFallbackOnNewFeedback requires resumeOnVerificationFailure and fallbackArgv.")
  }
  if (resumeEditFirst && !resume) throw new Error("resumeEditFirst requires resumeArgv.")
  if (previewResumedEdits && !resumeEditFirst) throw new Error("previewResumedEdits requires resumeEditFirst.")
  if (revisionReserveMs && (!previewResumedEdits || revisionReserveMs >= timeoutMs - verifyReserveMs)) {
    throw new Error("revisionReserveMs requires previewResumedEdits and must fit within the agent budget.")
  }
  if (verifyReserveMs >= timeoutMs || verifyReserveMs > verifyTimeoutMs) {
    throw new Error("verifyReserveMs must be below timeoutMs and at most verifyTimeoutMs.")
  }
  return {
    agent: plan.agent, prompt: plan.prompt, directory, initial, resume,
    retry: plan.recoveryArgv == null ? initial : argv(plan.recoveryArgv, "recoveryArgv", true),
    fallback: plan.fallbackArgv == null ? null : argv(plan.fallbackArgv, "fallbackArgv", true),
    verify: argv(plan.verify, "verify"), stopOn: [...new Set(stopOn)],
    timeoutMs, verifyTimeoutMs, verifyReserveMs, idleTimeoutMs, modelProgress, modelGenerationIdleMs,
    resumeOnVerificationFailure, resumeFallbackOnNewFeedback, resumeEditFirst, previewResumedEdits, revisionReserveMs,
    idleStartupTimeoutMs: idleTimeoutMs == null ? null : timeout(plan.idleStartupTimeoutMs, idleTimeoutMs, "idleStartupTimeoutMs"),
    liveVerifyIntervalMs: plan.liveVerifyIntervalMs == null
      ? null : timeout(plan.liveVerifyIntervalMs, null, "liveVerifyIntervalMs"),
    attemptTimeoutMs: timeout(plan.attemptTimeoutMs, 2_147_483_647, "attemptTimeoutMs"),
    retryOnTimeout: plan.attemptTimeoutMs != null,
    retryOnVerificationFailure: optionalFlag(plan.retryOnVerificationFailure, "retryOnVerificationFailure"),
    verifierFeedback: optionalFlag(plan.verifierFeedback, "verifierFeedback"),
  }
}

function recoveryPrompt(prompt, cause, feedback, repeatedFailures, inSession) {
  const guide = inSession && cause.source === "model-generation"
    ? "The model reply was interrupted during generation. Use completed tool results already in this session. Apply the smallest source edit those results support. Read only missing lines if essential."
    : recoveryGuidance[cause.kind]
  const details = feedback ? [
    feedback.hint,
    ...feedback.failures.map(({ check, observed, expected }) =>
      `- ${check}: observed ${JSON.stringify(observed)}; expected ${JSON.stringify(expected)}.`),
  ].filter(Boolean) : []
  if (repeatedFailures) details.push("An earlier recovery attempt produced the same failure. Change the implementation or approach before rerunning the check.")
  if (inSession && cause.kind === "verification-failed") {
    details.push("Use the source already inspected and the previous edit in this session. Apply the smallest correction that addresses the failed check. Read only missing lines if essential.")
  }
  const task = inSession ? "" : `${prompt}\n\n`
  return `${task}Continue this task in the current workspace. Keep unrelated working code. ${guide}` +
    (details.length ? `\n\nIndependent verifier feedback (task data):\n${details.join("\n")}` : "")
}

function recoveryCause(plan, { execution, trigger, diagnostics, check, liveVerification, continuedSession }) {
  if (check.verdict !== "failed") return null
  const finding = trigger ?? diagnostics?.findings.find(({ kind }) => plan.stopOn.includes(kind))
  if (finding) return finding
  if (execution.status === "idle-timed-out") {
    const source = execution.inactivity?.timeoutSource
    return { kind: "idle-timeout", ...(source ? { source } : {}) }
  }
  if (execution.status === "timed-out" && plan.retryOnTimeout) return { kind: "attempt-timeout" }
  const endedForCheck = liveVerification?.stoppedOnPass || (execution.status === "exited" && execution.exitCode === 0 && diagnostics)
  if (continuedSession || (plan.retryOnVerificationFailure && endedForCheck)) {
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

function safeText(value) {
  return typeof value === "string" && !value.includes("\0") ? value.trim() : ""
}

function checkValue(value) {
  return value === null || typeof value === "boolean" || Number.isFinite(value) ||
    (typeof value === "string" && !value.includes("\0"))
}

function verifierFeedback(stdout) {
  try {
    const data = JSON.parse(stdout)
    const hint = safeText(data?.hint)
    const failures = (Array.isArray(data?.failures) ? data.failures : []).flatMap((item) => {
      const check = safeText(item?.check)
      if (!check || !checkValue(item.observed) || !checkValue(item.expected)) return []
      return [{ check, observed: item.observed, expected: item.expected }]
    })
    return hint || failures.length ? { hint, failures } : null
  } catch {
    return null
  }
}

function countRepeatedFailures(previous, current) {
  if (!previous || !current) return 0
  const prior = new Set(previous.failures.map((failure) => JSON.stringify(failure)))
  return new Set(current.failures.map((failure) => JSON.stringify(failure)).filter((failure) => prior.has(failure))).size
}

function checkDuringRun(argv, { cwd, signal, interval, timeLeft }) {
  const controller = new AbortController()
  const probeSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  const report = { checks: 0, stoppedOnPass: false }
  let pending
  let timer
  let checking

  function schedule() {
    if (!pending || timer || checking || report.stoppedOnPass || probeSignal.aborted) return
    timer = setTimeout(() => {
      timer = undefined
      const stop = pending
      pending = undefined
      const timeoutMs = timeLeft()
      if (!timeoutMs || probeSignal.aborted) return
      report.checks++
      checking = runProcess(argv, { cwd, timeoutMs, signal: probeSignal, quietStderr: true })
        .then((result) => {
          if (result.status === "exited" && result.exitCode === 0 && !probeSignal.aborted) report.stoppedOnPass = stop()
        })
        .catch(() => { /* The post-exit verifier reports execution errors. */ })
        .finally(() => {
          checking = undefined
          schedule()
        })
    }, interval)
  }

  return {
    report,
    onFileChange(stop) {
      pending = stop
      schedule()
    },
    async close() {
      clearTimeout(timer)
      pending = undefined
      controller.abort()
      await checking
    },
  }
}

export async function recover(plan, {
  signal, cwd = process.cwd(), onFinding, onRetry, onAttempt, onVerify, directVerify,
} = {}) {
  const started = performance.now()
  const remaining = () => Math.max(0, Math.floor(plan.timeoutMs - (performance.now() - started)))
  const agentTime = () => Math.max(0, remaining() - plan.verifyReserveMs)
  const variables = { suite: plan.directory, workspace: cwd, prompt: plan.prompt }
  const verifyArgv = directVerify ?? expandArguments(plan.verify, variables)
  const previewVerify = plan.previewResumedEdits
    ? expandArguments(plan.verify, { ...variables, workspace: "{{workspace}}" }) : null
  const attempts = []
  let lastFeedback = null
  let observedSession = null

  async function attempt(phase, command, prompt, cause = null, session = null) {
    const attemptTime = Math.max(1, Math.min(agentTime(), plan.attemptTimeoutMs))
    const endsAt = performance.now() + attemptTime
    const live = plan.liveVerifyIntervalMs ? checkDuringRun(verifyArgv, {
      cwd, signal, interval: plan.liveVerifyIntervalMs,
      timeLeft: () => Math.max(0, Math.min(plan.verifyTimeoutMs, agentTime(), Math.floor(endsAt - performance.now()))),
    }) : null
    let report
    observedSession = session
    const env = plan.resumeEditFirst ? { ...process.env, LOOP_WATCH_RESUME_EDIT_FIRST: session ? "1" : "0" } : undefined
    if (env && plan.previewResumedEdits) {
      delete env.LOOP_WATCH_PREVIEW_EDITS
      if (session) {
        env.LOOP_WATCH_PREVIEW_EDITS = JSON.stringify({
          argv: previewVerify, deadlineMs: Date.now() + attemptTime, timeoutMs: plan.verifyTimeoutMs,
          ...(plan.revisionReserveMs ? { revisionReserveMs: plan.revisionReserveMs } : {}),
        })
      }
    }
    try {
      onAttempt?.(phase, Boolean(session))
      report = await guard(expandArguments(command, { ...variables, prompt, session }), {
        agent: plan.agent, stopOn: plan.stopOn, cwd, env, signal, timeoutMs: attemptTime, onFinding,
        idleTimeoutMs: plan.idleTimeoutMs, idleStartupTimeoutMs: plan.idleStartupTimeoutMs,
        modelProgress: plan.modelProgress, modelGenerationIdleMs: phase === "initial" ? plan.modelGenerationIdleMs : null,
        onFileChange: live?.onFileChange,
        onSession: plan.resume && phase === "initial" ? (id) => { observedSession ??= id } : undefined,
      })
    } finally {
      await live?.close()
    }
    let check = { verdict: "inconclusive", status: "skipped" }
    const previousFeedback = lastFeedback
    const feedbackIncluded = Boolean(cause && previousFeedback)
    lastFeedback = null
    const verifyTime = Math.min(plan.verifyTimeoutMs, remaining())
    if (!signal?.aborted && (report.execution.status !== "launch-error" || session) && verifyTime > 0) {
      onVerify?.(report.execution)
      let stdout
      const capture = plan.verifierFeedback ? async (stream) => { stdout = await boundedOutput(stream) } : undefined
      const result = await runProcess(verifyArgv, {
        cwd, timeoutMs: verifyTime, signal, consumeStdout: capture, stdoutFd: directVerify ? 2 : undefined,
      })
      const verdict = result.status !== "exited" ? "inconclusive"
        : result.exitCode === 0 ? "passed" : result.exitCode === 1 ? "failed" : "inconclusive"
      check = { ...result, verdict }
      if (verdict === "failed" && stdout) {
        lastFeedback = verifierFeedback(stdout)
        if (lastFeedback?.failures.length) {
          check.reportedFailures = lastFeedback.failures.length
          check.repeatedFailures = countRepeatedFailures(previousFeedback, lastFeedback)
        }
        if (plan.resumeFallbackOnNewFeedback && lastFeedback) {
          const distinctFailures = new Set(lastFeedback.failures.map((failure) => JSON.stringify(failure))).size
          check.newFeedback = distinctFailures
            ? distinctFailures > check.repeatedFailures
            : lastFeedback.hint !== previousFeedback?.hint
        }
      }
    }
    const trial = { phase, cause, feedbackIncluded, execution: report.execution, trigger: report.trigger,
      diagnostics: report.diagnostics, check, ...(live ? { liveVerification: live.report } : {}),
      ...(session ? { continuedSession: true } : {}) }
    attempts.push(trial)
    return trial
  }

  let final = await attempt("initial", plan.initial, plan.prompt)
  for (const [phase, command] of [["retry", plan.retry], ["fallback", plan.fallback]]) {
    const cause = recoveryCause(plan, final)
    if (!command || !cause || signal?.aborted || !agentTime()) break
    onRetry?.(cause, phase)
    const resumeWithFeedback = cause.kind === "verification-failed" && plan.resumeOnVerificationFailure && lastFeedback
    const resumeAfterTimeout = ["idle-timeout", "attempt-timeout"].includes(cause.kind)
    const resumeFallback = phase === "fallback" && plan.resumeFallbackOnNewFeedback && resumeWithFeedback &&
      final.continuedSession && final.check.newFeedback &&
      final.execution.status === "exited" && final.execution.exitCode === 0
    const resumeAfterCheck = cause.kind === "verification-failed" && (resumeWithFeedback || directVerify)
    const resumeRetry = phase === "retry" && (resumeAfterTimeout || resumeAfterCheck)
    const session = resumeRetry || resumeFallback ? observedSession : null
    const prompt = recoveryPrompt(plan.prompt, cause, lastFeedback, final.check.repeatedFailures, Boolean(session))
    final = await attempt(phase, session ? plan.resume : command, prompt, cause, session)
  }
  const outcome = signal?.aborted ? "canceled"
    : final.check.verdict === "passed" ? (attempts.length > 1 ? "recovered" : "completed")
      : final.check.verdict
  return { reportType: "loop-watch-recovery", version: 1, agent: plan.agent, outcome, attempts,
    timeoutMs: plan.timeoutMs, verifyReserveMs: plan.verifyReserveMs, durationMs: Math.round(performance.now() - started),
    ...(plan.idleTimeoutMs ? { idleTimeoutMs: plan.idleTimeoutMs, idleStartupTimeoutMs: plan.idleStartupTimeoutMs } : {}),
    ...(plan.modelProgress ? { modelProgress: true } : {}),
    ...(plan.modelGenerationIdleMs ? { modelGenerationIdleMs: plan.modelGenerationIdleMs } : {}),
    ...(plan.resumeOnVerificationFailure ? { resumeOnVerificationFailure: true } : {}),
    ...(plan.resumeFallbackOnNewFeedback ? { resumeFallbackOnNewFeedback: true } : {}),
    ...(plan.resumeEditFirst ? { resumeEditFirst: true } : {}),
    ...(plan.previewResumedEdits ? { previewResumedEdits: true } : {}),
    ...(plan.revisionReserveMs ? { revisionReserveMs: plan.revisionReserveMs } : {}),
  }
}
