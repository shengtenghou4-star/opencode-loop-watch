#!/usr/bin/env node
import { parseArgs } from "node:util"
import { agents, inspectRun } from "./run-input.js"
import { compareRuns, readRunReport } from "./run-compare.js"
import { detail, htmlComparison, htmlReport, textComparison } from "./run-report.js"

const help = `Watch an agent's JSONL output in real time or inspect a saved run.
Usage: loop-watch --agent <codex|opencode|claude> [--format <text|json|html>] [--fail-on-warning] [file.jsonl]
Reads stdin when no file is given. Warnings go to stderr. The report goes to stdout.
Use loop-watch compare --help to compare two runs.`

const compareHelp = `Compare two Loop Watch JSON reports or two traces from the same agent.
Usage: loop-watch compare <baseline> <candidate> [--agent <codex|opencode|claude>] [--format <text|json|html>]
Use --agent for raw JSONL traces. Optional --baseline-label and --candidate-label name the runs.
Use --baseline-check and --candidate-check with passed or failed to include external test results.
Use --note to record which setting changed or how the runs were verified.
Use --fail-on-regression to exit with code 2 on increased same-agent findings, a newly failed run, or a check that went from passed to failed.`
const formats = ["text", "json", "html"]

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
  if (process.argv[2] === "compare") return compareCommand(process.argv.slice(3))
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      agent: { type: "string" }, format: { type: "string", default: "text" },
      "fail-on-warning": { type: "boolean" }, help: { type: "boolean", short: "h" },
    },
  })
  if (values.help) {
    console.log(help)
    return 0
  }
  if (!agents.includes(values.agent) || !formats.includes(values.format) || positionals.length > 1) {
    throw new Error(help)
  }
  const report = await inspectRun(values.agent, positionals[0], (finding) => {
    console.error(`Loop Watch · line ${finding.line} · ${detail(finding)}`)
  })
  if (values.format === "json") console.log(JSON.stringify(report, null, 2))
  else if (values.format === "html") console.log(htmlReport(report))
  else printReport(report)
  return values["fail-on-warning"] && report.findings.length > 0 ? 2 : 0
}

try {
  process.exitCode = await main()
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
