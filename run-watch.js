#!/usr/bin/env node
import { createReadStream } from "node:fs"
import { createInterface } from "node:readline"
import { parseArgs } from "node:util"
import { createRunDiagnostics } from "./run-diagnostics.js"
import { detail, htmlReport } from "./run-report.js"

const help = `Watch an agent's JSONL output in real time or inspect a saved run.
Usage: loop-watch --agent <codex|opencode> [--format <text|json|html>] [--fail-on-warning] [file.jsonl]
Reads stdin when no file is given. Warnings go to stderr. The report goes to stdout.`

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

async function main() {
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
  if (!["codex", "opencode"].includes(values.agent) || !["text", "json", "html"].includes(values.format) || positionals.length > 1) {
    throw new Error(help)
  }
  const input = positionals.length ? createReadStream(positionals[0], { encoding: "utf8" }) : process.stdin
  const lines = createInterface({ input, crlfDelay: Infinity })
  const diagnostics = createRunDiagnostics(values.agent)
  let ignoredLines = 0
  let line = 0
  for await (const value of lines) {
    line++
    if (!value.trim()) continue
    let raw
    try {
      raw = JSON.parse(value.trim())
    } catch {
      ignoredLines++
      continue
    }
    if (typeof raw?.type !== "string") {
      ignoredLines++
      continue
    }
    const finding = diagnostics.observe(raw, line)
    if (finding) console.error(`Loop Watch · line ${line} · ${detail(finding)}`)
  }

  const report = { ...diagnostics.report(), ignoredLines }
  if (!report.activity.events) throw new Error(`No supported ${values.agent} events found. Check the selected agent and its JSONL output flag.`)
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
