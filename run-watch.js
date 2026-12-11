#!/usr/bin/env node
import { parseArgs } from "node:util"
import { resolve } from "node:path"
import { agents, inspectRun } from "./run-input.js"
import { compareRuns, findingTitles, readRunReport } from "./run-compare.js"
import { benchmark } from "./bench-run.js"
import { readBenchConfig } from "./bench-config.js"
import { guard } from "./run-guard.js"
import { readRecoveryPlan, recover } from "./run-recover.js"
import { openCodeRunHelp, prepareOpenCodeRun } from "./run-opencode.js"
import { evaluate } from "./run-evaluate.js"
import { evidencePolicies } from "./run-diagnostics.js"
import { detail, guardOutcome, htmlBenchmark, htmlComparison, htmlEvaluation, htmlGuard, htmlReport, noGuardEvents, textBenchmark, textComparison, textEvaluation } from "./run-report.js"

const help = `Watch an agent's JSONL output in real time or inspect a saved run.
Usage: loop-watch --agent <codex|opencode|claude> [--policy <standard|conservative>] [--format <text|json|html>] [--fail-on-warning] [file.jsonl]
Reads stdin when no file is given. Warnings go to stderr. The report goes to stdout.
Use run --help to run and verify an OpenCode task, guard --help for live monitoring, recover --help for custom recovery plans, evaluate --help for labeled traces, compare --help for two runs, or bench --help for paired benchmarks.`

const compareHelp = `Compare two Loop Watch JSON reports or two traces from the same agent.
Usage: loop-watch compare <baseline> <candidate> [--agent <codex|opencode|claude>] [--format <text|json|html>]
Use --agent for raw JSONL traces. Optional --baseline-label and --candidate-label name the runs.
Use --baseline-check and --candidate-check with passed or failed to include external test results.
Use --note to record which setting changed or how the runs were verified.
Use --fail-on-regression to exit with code 2 on increased same-agent findings, a newly failed run, or a check that went from passed to failed.`
const formats = ["text", "json", "html"]
const benchHelp = `Run a paired benchmark with fresh fixtures and independent checks.
Usage: loop-watch bench suite.json [--format <text|json|html>] [--fail-on-regression] [--artifacts <directory>]
Keep raw tool logs locally only when --artifacts is given.
With --fail-on-regression, exit 2 if a passing baseline becomes a failing candidate, or 1 if any pair is inconclusive.`
const guardHelp = `Start an agent, inspect its live JSONL events, and report whether it completed or stopped.
Usage: loop-watch guard --agent <codex|opencode|claude> [--policy <conservative|standard>] [--stop-on <finding>] [--timeout-ms <milliseconds>] [--trace <new-file>] [--format <text|json|html>] -- <agent command> [arguments...]
The default policy observes and reports. Repeat --stop-on to stop the process tree on any selected finding:
  ${Object.keys(findingTitles).join(", ")}
Evidence policy defaults to conservative. Select standard to use the original broader repetition rules.
Exit 2 on a policy finding, 124 on the time limit, or 130 on cancellation. Otherwise, the agent's exit code is preserved when available.
Use --trace to save the original JSONL. The file must not exist.`
const evaluateHelp = `Replay labeled JSONL traces under the standard and conservative policies.
Usage: loop-watch evaluate manifest.json [--format <text|json|html>]`
const recoverHelp = `Run and verify a task, then apply the bounded recovery plan if the output still fails.
Usage: loop-watch recover plan.json [--format <text|json>]
Use a plan with the task prompt, JSONL agent argv, and an independent verify command.`
const recoveryLabels = {
  ...findingTitles, "verification-failed": "Verification failed", "attempt-timeout": "Attempt time limit",
  "idle-timeout": "No agent activity",
}

function printReport(report) {
  const { activity } = report
  console.log(`Loop Watch · ${report.agent} · ${report.status}`)
  console.log(`File reads ${activity.fileReads} · File change events ${activity.fileChanges} · Commands ${activity.commands}`)
  console.log(`Failed tests ${activity.failedTests} · Launch failures ${activity.launchFailures}`)
  if (report.usage) {
    console.log(`Tokens · ${report.usage.input} input (${report.usage.cachedInput} cached) · ${report.usage.output} output`)
  }
  for (const finding of report.findings) console.log(`Line ${finding.line} · ${detail(finding)}`)
  if (!report.findings.length) console.log("No monitored patterns detected.")
  if (report.ignoredLines) console.log(`Ignored ${report.ignoredLines} non-event lines.`)
}

async function compareCommand(args) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      agent: { type: "string" }, format: { type: "string", default: "text" },
      "baseline-label": { type: "string", default: "Baseline" }, "candidate-label": { type: "string", default: "Candidate" },
      "baseline-check": { type: "string" }, "candidate-check": { type: "string" },
      note: { type: "string" }, "fail-on-regression": { type: "boolean" }, help: { type: "boolean", short: "h" },
    },
  })
  if (values.help) {
    console.log(compareHelp)
    return 0
  }
  const checks = { baseline: values["baseline-check"] ?? null, candidate: values["candidate-check"] ?? null }
  const labels = { baseline: values["baseline-label"], candidate: values["candidate-label"] }
  if (positionals.length !== 2 || !formats.includes(values.format) || (values.agent !== undefined && !agents.includes(values.agent)) ||
      Object.values(checks).some((value) => ![null, "passed", "failed"].includes(value))) {
    throw new Error(compareHelp)
  }
  const [baseline, candidate] = await Promise.all(positionals.map(
    (file) => values.agent ? inspectRun(values.agent, file) : readRunReport(file),
  ))
  const report = { ...compareRuns(baseline, candidate, labels, checks), note: values.note || null }
  if (values.format === "json") console.log(JSON.stringify(report, null, 2))
  else if (values.format === "html") console.log(htmlComparison(report))
  else console.log(textComparison(report))
  return values["fail-on-regression"] && report.regression.detected ? 2 : 0
}

async function main() {
  if (process.argv[2] === "run") return openCodeRunCommand(process.argv.slice(3))
  if (process.argv[2] === "guard") return guardCommand(process.argv.slice(3))
  if (process.argv[2] === "recover") return recoverCommand(process.argv.slice(3))
  if (process.argv[2] === "evaluate") return evaluateCommand(process.argv.slice(3))
  if (process.argv[2] === "compare") return compareCommand(process.argv.slice(3))
  if (process.argv[2] === "bench") return benchCommand(process.argv.slice(3))
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      agent: { type: "string" }, format: { type: "string", default: "text" }, policy: { type: "string", default: "standard" },
      "fail-on-warning": { type: "boolean" }, help: { type: "boolean", short: "h" },
    },
  })
  if (values.help) {
    console.log(help)
    return 0
  }
  if (!agents.includes(values.agent) || !formats.includes(values.format) ||
      !evidencePolicies.includes(values.policy) || positionals.length > 1) {
    throw new Error(help)
  }
  const report = await inspectRun(values.agent, positionals[0], (finding) => {
    console.error(`Loop Watch · line ${finding.line} · ${detail(finding)}`)
  }, values.policy)
  if (values.format === "json") console.log(JSON.stringify(report, null, 2))
  else if (values.format === "html") console.log(htmlReport(report))
  else printReport(report)
  return values["fail-on-warning"] && report.findings.length > 0 ? 2 : 0
}

async function openCodeRunCommand(args) {
  const command = await prepareOpenCodeRun(args)
  if (!command) {
    console.log(openCodeRunHelp)
    return 0
  }
  return runRecovery(command.plan, command)
}

async function recoverCommand(args) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: { format: { type: "string", default: "text" }, help: { type: "boolean", short: "h" } },
  })
  if (values.help) {
    console.log(recoverHelp)
    return 0
  }
  if (positionals.length !== 1 || !["text", "json"].includes(values.format)) throw new Error(recoverHelp)
  return runRecovery(await readRecoveryPlan(positionals[0]), values)
}

function executionStatus(result) {
  const info = result.errorCode ?? (result.exitCode ? `exit ${result.exitCode}` : null)
  return info ? `${result.status} (${info})` : result.status
}

async function runRecovery(plan, { format, directVerify }) {
  const controller = new AbortController()
  const cancel = () => controller.abort()
  process.on("SIGINT", cancel)
  process.on("SIGTERM", cancel)
  try {
    const report = await recover(plan, {
      signal: controller.signal, directVerify,
      onAttempt: directVerify && ((phase, continued) => {
        const action = continued ? "Continuing the OpenCode session" : phase === "initial" ? "Starting OpenCode" : "Starting a fresh OpenCode session"
        console.error(`Loop Watch · ${action}`)
      }),
      onVerify: directVerify && ((execution) => {
        console.error(`Loop Watch · OpenCode ${executionStatus(execution)} · Running check`)
      }),
      onFinding(finding, stopped) {
        if (stopped) console.error(`Loop Watch · Stopping agent · line ${finding.line} · ${detail(finding)}`)
      },
      onRetry(cause, phase) {
        console.error(`Loop Watch · Starting ${phase} · ${recoveryLabels[cause.kind]}`)
      },
    })
    if (format === "json") console.log(JSON.stringify(report, null, 2))
    else {
      console.log(`Loop Watch recovery · ${report.outcome} · ${report.durationMs} ms`)
      for (const [index, { execution, trigger, check, phase, liveVerification, continuedSession }] of report.attempts.entries()) {
        const evidence = trigger ? ` · ${findingTitles[trigger.kind]} at line ${trigger.line}`
          : liveVerification?.stoppedOnPass ? " · live verifier passed" : ""
        const action = directVerify && continuedSession ? `${phase}, same session` : phase
        const status = directVerify ? executionStatus(execution) : execution.status
        const checkStatus = directVerify && check.verdict === "inconclusive" && check.status !== "skipped"
          ? ` (${executionStatus(check)})` : ""
        console.log(`Attempt ${index + 1} · ${action} · ${status}${evidence} · check ${check.verdict}${checkStatus}`)
      }
    }
    if (report.outcome === "canceled") return 130
    if (report.outcome === "inconclusive") return 1
    return report.outcome === "failed" ? 2 : 0
  } finally {
    process.off("SIGINT", cancel)
    process.off("SIGTERM", cancel)
  }
}

async function guardCommand(args) {
  const separator = args.indexOf("--")
  const { values } = parseArgs({
    args: separator === -1 ? args : args.slice(0, separator),
    options: {
      agent: { type: "string" }, "stop-on": { type: "string", multiple: true, default: [] },
      policy: { type: "string", default: "conservative" },
      "timeout-ms": { type: "string" }, trace: { type: "string" },
      format: { type: "string", default: "text" }, help: { type: "boolean", short: "h" },
    },
  })
  if (values.help) {
    console.log(guardHelp)
    return 0
  }
  const timeoutMs = values["timeout-ms"] === undefined ? undefined : Number(values["timeout-ms"])
  const stopOn = [...new Set(values["stop-on"])]
  if (separator === -1 || !args[separator + 1] || !agents.includes(values.agent) || !formats.includes(values.format) ||
      !evidencePolicies.includes(values.policy) || stopOn.some((kind) => !Object.hasOwn(findingTitles, kind)) ||
      (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647))) {
    throw new Error(guardHelp)
  }
  const controller = new AbortController()
  const cancel = () => controller.abort()
  process.on("SIGINT", cancel)
  process.on("SIGTERM", cancel)
  try {
    const report = await guard(args.slice(separator + 1), {
      agent: values.agent, policy: values.policy, stopOn, timeoutMs, trace: values.trace, signal: controller.signal,
      onFinding(finding, stopped) {
        const action = stopped ? "Stopping agent" : "Warning"
        console.error(`Loop Watch · ${action} · line ${finding.line} · ${detail(finding)}`)
      },
    })
    if (values.format === "json") console.log(JSON.stringify(report, null, 2))
    else if (values.format === "html") console.log(htmlGuard(report))
    else {
      console.log(`Loop Watch guard · ${guardOutcome(report)} · ${report.execution.durationMs} ms`)
      if (report.diagnostics) printReport(report.diagnostics)
      else console.log(noGuardEvents)
    }
    const { execution } = report
    if (execution.status === "stopped") return 2
    if (execution.status === "timed-out") return 124
    if (execution.status === "canceled") return 130
    if (execution.status === "launch-error") return execution.errorCode === "ENOENT" ? 127 : 126
    return execution.exitCode || (execution.status === "exited" && report.diagnostics ? 0 : 1)
  } finally {
    process.off("SIGINT", cancel)
    process.off("SIGTERM", cancel)
  }
}

async function evaluateCommand(args) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: { format: { type: "string", default: "text" }, help: { type: "boolean", short: "h" } },
  })
  if (values.help) {
    console.log(evaluateHelp)
    return 0
  }
  if (positionals.length !== 1 || !formats.includes(values.format)) throw new Error(evaluateHelp)
  const report = await evaluate(positionals[0])
  if (values.format === "json") console.log(JSON.stringify(report, null, 2))
  else if (values.format === "html") console.log(htmlEvaluation(report))
  else console.log(textEvaluation(report))
  return 0
}

async function benchCommand(args) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      format: { type: "string", default: "text" }, artifacts: { type: "string" },
      "fail-on-regression": { type: "boolean" }, help: { type: "boolean", short: "h" },
    },
  })
  if (values.help) {
    console.log(benchHelp)
    return 0
  }
  if (positionals.length !== 1 || !formats.includes(values.format)) throw new Error(benchHelp)
  const config = await readBenchConfig(positionals[0])
  const controller = new AbortController()
  const cancel = () => controller.abort()
  process.on("SIGINT", cancel)
  process.on("SIGTERM", cancel)
  try {
    const report = await benchmark(config, { signal: controller.signal, artifacts: values.artifacts })
    controller.signal.throwIfAborted()
    if (report.artifactFolder) console.error(`Local logs: ${resolve(values.artifacts, report.artifactFolder)}`)
    if (values.format === "json") console.log(JSON.stringify(report, null, 2))
    else if (values.format === "html") console.log(htmlBenchmark(report))
    else console.log(textBenchmark(report))
    if (values["fail-on-regression"]) {
      if (report.summary.regressed) return 2
      if (report.summary.inconclusive) return 1
    }
    return 0
  } catch (error) {
    if (controller.signal.aborted) return 130
    throw error
  } finally {
    process.off("SIGINT", cancel)
    process.off("SIGTERM", cancel)
  }
}

try {
  process.exitCode = await main()
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
