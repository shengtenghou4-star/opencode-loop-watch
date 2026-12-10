import { readFile } from "node:fs/promises"
import { agents } from "./run-input.js"

const activityKeys = {
  fileReads: "File reads",
  fileChanges: "File change events",
  commands: "Commands",
  failedTests: "Failed tests",
  launchFailures: "Launch failures",
}
const tokenKeys = { input: "Observed input tokens", output: "Observed output tokens", cachedInput: "Observed cached input tokens" }
export const findingTitles = {
  "repeated-file-reads": "Repeated file reads",
  "repeated-test-failure": "Repeated test failures",
  "repeated-launch-failure": "Repeated launch failures",
}
export const statusLabels = {
  completed: "Turn completed",
  failed: "Run reported an error",
  "model-stopped": "Model stopped",
  unknown: "No final status reported",
}

function counter(number) {
  return Number.isSafeInteger(number) && number >= 0
}

export async function readRunReport(path) {
  const text = await readFile(path, "utf8")
  let report
  try {
    report = JSON.parse(text.trim())
  } catch {
    throw new Error(`Invalid JSON in ${path}. Pass a Loop Watch JSON report or use --agent for JSONL traces.`)
  }
  const hasCounters = Object.keys(activityKeys).every((key) => counter(report?.activity?.[key]))
  const hasUsage = report?.usage == null || Object.keys(tokenKeys).every((key) => counter(report.usage[key]))
  const hasFindings = Array.isArray(report?.findings) && report.findings.every(
    (finding) => Object.hasOwn(findingTitles, finding?.kind) && counter(finding?.line) && finding.line > 0,
  )
  if (!agents.includes(report?.agent) || !Object.hasOwn(statusLabels, report?.status) || !hasCounters || !hasUsage || !hasFindings) {
    throw new Error(`Invalid Loop Watch run report in ${path}. This command expects the output of --format json.`)
  }
  return report
}

function compareMetrics(labels, baseline, candidate, comparable) {
  return Object.entries(labels).map(([key, label]) => {
    const before = baseline?.[key] ?? null
    const after = candidate?.[key] ?? null
    return { label, baseline: before, candidate: after, delta: comparable && before !== null && after !== null ? after - before : null }
  })
}

export function compareRuns(baseline, candidate, labels, checks) {
  const sameAgent = baseline.agent === candidate.agent
  const activity = compareMetrics(activityKeys, baseline.activity, candidate.activity, sameAgent)
  const tokens = compareMetrics(tokenKeys, baseline.usage, candidate.usage, sameAgent)
  const findings = Object.entries(findingTitles).map(([kind, title]) => {
    const lines = (report) => report.findings.filter((finding) => finding.kind === kind).map((finding) => finding.line)
    return { kind, title, baseline: lines(baseline), candidate: lines(candidate) }
  })
  const increasedFindings = sameAgent ? findings.filter((item) => item.candidate.length > item.baseline.length).map((item) => item.kind) : []
  const checkRegressed = checks.baseline === "passed" && checks.candidate === "failed"
  const runFailed = ["completed", "model-stopped"].includes(baseline.status) && candidate.status === "failed"
  return {
    baseline: { label: labels.baseline, agent: baseline.agent, status: baseline.status, check: checks.baseline },
    candidate: { label: labels.candidate, agent: candidate.agent, status: candidate.status, check: checks.candidate },
    sameAgent,
    metrics: [...activity, ...tokens.filter((item) => item.baseline !== null || item.candidate !== null)],
    findings,
    regression: { detected: checkRegressed || runFailed || increasedFindings.length > 0, checkRegressed, runFailed, increasedFindings },
  }
}
