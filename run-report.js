import { findingTitles, statusLabels } from "./run-compare.js"
import { agentLabels } from "./run-input.js"

export function detail(finding) {
  switch (finding.kind) {
    case "repeated-file-reads":
      return `${finding.files} files returned unchanged content ${finding.runs} times without an observed edit. Check whether the agent can narrow its reads.`
    case "repeated-test-failure":
      return `${finding.runner} returned the same failure ${finding.runs} times (exit ${finding.exitCode}). Check the failure before retrying.`
    case "repeated-launch-failure":
      return `The same command failed ${finding.runs} times without returning an exit code. Check permissions or whether the process could start.`
  }
}

function escape(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char])
}

function page(title, body) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)}</title>
<style>
:root{color-scheme:dark;--paper:#0d1623;--panel:#172435;--border:#30445a;--ink:#f4f7fb;--muted:#b4c4d7;--signal:#ffd489;--accent:#97e9c0}
*{box-sizing:border-box}body{font:16px/1.6 system-ui,sans-serif;margin:0;background:var(--paper);color:var(--ink)}
main{max-width:960px;margin:auto;padding:48px 28px 28px}header{padding-bottom:22px;border-bottom:1px solid var(--border)}
h1,h2,h3,p{margin:0}h1{font-size:clamp(30px,5vw,48px);line-height:1.16;letter-spacing:-.04em}header p,footer{color:var(--muted)}header p{margin-top:10px}
.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin:26px 0}
.metrics div{padding:16px 18px;border:1px solid var(--border);border-radius:10px;background:var(--panel)}.metrics strong,.metrics span{display:block}.metrics strong{font-size:27px;line-height:1.1;color:var(--accent);font-variant-numeric:tabular-nums}.metrics span{margin-top:7px;color:var(--muted)}
h2{font-size:23px}.timeline{list-style:none;margin:14px 0 0;padding:0;border-top:1px solid var(--border)}
.timeline li{display:flex;align-items:baseline;gap:18px;padding:15px 0;border-bottom:1px solid var(--border)}.line{color:var(--signal);font:14px ui-monospace,monospace;white-space:nowrap}h3{font-size:17px}.timeline p{color:var(--muted);margin-top:4px}footer{margin-top:24px;font-size:14px}.empty{color:var(--accent);margin-top:12px}
.comparison{margin-top:24px}.table-wrap{overflow-x:auto;margin:10px 0 24px;border:1px solid var(--border);border-radius:10px}
table{border-collapse:collapse;width:100%;min-width:520px}thead{background:var(--panel);color:var(--muted)}th,td{text-align:left;padding:8px 14px;border-bottom:1px solid var(--border);font-variant-numeric:tabular-nums}tbody tr:last-child>*{border-bottom:none}tbody th{font-weight:500}th:first-child{width:38%}td small{display:block;font-size:13px;color:var(--muted)}.flag,.failed{color:var(--signal)}.passed{color:var(--accent)}
@media(max-width:500px){main{padding:28px 18px}.timeline li{display:block}.line{display:block;margin-bottom:5px}}
</style></head>
<body><main>${body}</main></body></html>`
}

const usageCoverage = {
  opencode: "Token counts cover the steps present in the OpenCode stream.",
  codex: "Token counts are summed from completed Codex turns.",
  claude: "Token counts come from Claude Code's result events.",
}

function htmlActivity(report) {
  const { activity, findings, usage } = report
  const overview = [["File reads", activity.fileReads], ["File change events", activity.fileChanges], ["Commands", activity.commands]]
  if (usage) overview.push(["Observed input tokens", usage.input])
  const metrics = overview.map(([label, count]) => `<div><strong>${count.toLocaleString("en-US")}</strong><span>${label}</span></div>`).join("\n")
  const timeline = findings.map((finding) => `<li><span class="line">Line ${escape(finding.line)}</span><div><h3>${findingTitles[finding.kind]}</h3><p>${escape(detail(finding))}</p></div></li>`).join("\n")
  return `
<section class="metrics" aria-label="Run activity">${metrics}</section>
<section><h2>${findings.length} ${findings.length === 1 ? "finding" : "findings"}</h2>${timeline ? `<ol class="timeline">${timeline}</ol>` : '<p class="empty">No monitored patterns detected.</p>'}</section>
<footer><p>${usage ? escape(usageCoverage[report.agent]) + " " : ""}Prompts, paths, command arguments, and tool output are excluded.</p></footer>`
}

export function htmlReport(report) {
  return page(`Loop Watch · ${report.agent} run report`, `
<header><h1>Loop Watch run report</h1><p>${agentLabels[report.agent]} · ${escape(statusLabels[report.status] ?? report.status)}</p></header>
${htmlActivity(report)}`)
}

export const noGuardEvents = "No supported events received. Check the agent's JSONL output flag."

export function guardOutcome({ execution, trigger, policy }) {
  const { status, exitCode, errorCode } = execution
  switch (status) {
    case "stopped": return `Stopped at line ${trigger.line} · ${findingTitles[trigger.kind]}`
    case "timed-out": return `Stopped after the ${number(policy.timeoutMs)} ms time limit`
    case "canceled": return "Canceled by a signal"
    case "launch-error": return `Could not start the agent${errorCode ? ` (${errorCode})` : ""}`
    case "terminated": return "Agent terminated by a signal"
    default: return `Agent exited with code ${exitCode}`
  }
}

export function htmlGuard(report) {
  const { diagnostics, execution } = report
  return page("Loop Watch guard report", `
<header><h1>Loop Watch guard report</h1><p>${agentLabels[report.agent]} · ${escape(guardOutcome(report))} · ${number(execution.durationMs)} ms</p><p>Evidence policy · ${escape(report.policy.evidence ?? "standard")}</p></header>
${diagnostics ? htmlActivity(diagnostics) : `<p class="empty">${noGuardEvents}</p>`}`)
}

const evaluationMeasures = {
  loopsCaught: "Loops caught", loopsMissed: "Loops missed", falseStops: "Healthy runs stopped", healthyAllowed: "Healthy runs allowed",
}

function evaluationOutcome(trigger) {
  return trigger ? `Stop at line ${trigger.line} · ${findingTitles[trigger.kind]}` : "Allow"
}

export function textEvaluation({ name, summary, cases }) {
  return [
    name, `${cases.length} labeled traces · standard → conservative`,
    ...Object.entries(evaluationMeasures).map(([key, label]) => `${label} · ${summary.standard[key]} → ${summary.conservative[key]}`),
    ...cases.map(({ id, expected, policies }) =>
      `${id} (${expected}) · ${evaluationOutcome(policies.standard.trigger)} → ${evaluationOutcome(policies.conservative.trigger)}`),
  ].join("\n")
}

export function htmlEvaluation({ name, summary, cases }) {
  const totals = Object.entries(evaluationMeasures).map(([key, label]) =>
    `<tr><th scope="row">${label}</th><td>${summary.standard[key]}</td><td>${summary.conservative[key]}</td></tr>`).join("\n")
  const rows = cases.map(({ id, agent, origin, expected, policies }) =>
    `<tr><th scope="row">${escape(id)}<br><small>${agentLabels[agent]} · ${origin}</small></th><td>${expected}</td><td>${escape(evaluationOutcome(policies.standard.trigger))}</td><td>${escape(evaluationOutcome(policies.conservative.trigger))}</td></tr>`).join("\n")
  return page(name, `
<header><h1>${escape(name)}</h1><p>${cases.length} labeled traces · replayed without a model API</p></header>
<section class="comparison"><h2>Results</h2><div class="table-wrap" role="region" aria-label="Evaluation results" tabindex="0"><table><thead><tr><th scope="col">Measure</th><th scope="col">Standard</th><th scope="col">Conservative</th></tr></thead><tbody>${totals}</tbody></table></div></section>
<section><h2>Individual traces</h2><div class="table-wrap" role="region" aria-label="Labeled traces" tabindex="0"><table><thead><tr><th scope="col">Case</th><th scope="col">Expected</th><th scope="col">Standard</th><th scope="col">Conservative</th></tr></thead><tbody>${rows}</tbody></table></div></section>
<footer><p>Expected outcomes and stop conditions come from the manifest. Replayed decisions show the first matching event in each trace.</p></footer>`)
}

function number(value) {
  return value?.toLocaleString("en-US") ?? "—"
}

function signed(value) {
  return value > 0 ? `+${number(value)}` : number(value)
}

function comparisonRows({ baseline, candidate, metrics }) {
  return [
    ["Agent", agentLabels[baseline.agent], agentLabels[candidate.agent], "—"],
    ["Agent status", statusLabels[baseline.status], statusLabels[candidate.status], "—"],
    ["External check", baseline.check ?? "—", candidate.check ?? "—", "—"],
    ...metrics.map((row) => [row.label, number(row.baseline), number(row.candidate), signed(row.delta)]),
  ]
}

const compareNote = "Agent status comes from the trace. External checks come from the values supplied to the comparison."
const crossAgentNote = "Deltas are omitted when the agents use different event streams."

function outcomeText({ detected }) {
  return detected ? "Regression detected" : "No monitored regression detected"
}

export function textComparison(report) {
  const { baseline, candidate, sameAgent, findings, regression } = report
  const source = (lines) => lines.length ? `${lines.length} (lines ${lines.join(", ")})` : "0"
  return [
    `Loop Watch comparison · ${outcomeText(regression)}`,
    `${baseline.label} → ${candidate.label}`,
    ...(report.note ? [report.note] : []),
    ...comparisonRows(report).map(([label, before, after, delta]) => `${label} · ${before} → ${after}${delta !== "—" ? ` (${delta})` : ""}`),
    ...findings.map((finding) => `${finding.title} · ${source(finding.baseline)} → ${source(finding.candidate)}`),
    compareNote,
    ...(sameAgent ? [] : [crossAgentNote]),
  ].join("\n")
}

export function htmlComparison(report) {
  const { baseline, candidate, sameAgent, findings, regression } = report
  const headers = `<thead><tr><th scope="col">Measure</th><th scope="col">${escape(baseline.label)}</th><th scope="col">${escape(candidate.label)}</th><th scope="col">Change</th></tr></thead>`
  const rows = comparisonRows(report).map(([label, ...cells]) => {
    const values = cells.map((cell) => `<td${cell === "passed" || cell === "failed" ? ` class="${cell}"` : ""}>${escape(cell)}</td>`)
    return `<tr><th scope="row">${label}</th>${values.join("")}</tr>`
  }).join("\n")
  const evidence = (lines) => `${lines.length}${lines.length ? `<small>${lines.length === 1 ? "Line" : "Lines"} ${lines.map(escape).join(", ")}</small>` : ""}`
  const findingRows = findings.map(({ title, baseline: before, candidate: after }) =>
    `<tr><th scope="row">${title}</th><td>${evidence(before)}</td><td>${evidence(after)}</td><td>${signed(sameAgent ? after.length - before.length : null)}</td></tr>`,
  ).join("\n")
  return page("Loop Watch comparison", `
<header><h1>Loop Watch comparison</h1><p class="${regression.detected ? "flag" : ""}">${escape(outcomeText(regression))}</p>${report.note ? `<p>${escape(report.note)}</p>` : ""}</header>
<section class="comparison"><h2>Observed activity</h2><div class="table-wrap"><table>${headers}<tbody>${rows}</tbody></table></div></section>
<section><h2>Findings and trace lines</h2><div class="table-wrap"><table>${headers}<tbody>${findingRows}</tbody></table></div></section>
<footer><p>${escape(compareNote)}${sameAgent ? "" : ` ${escape(crossAgentNote)}`}</p></footer>`)
}

function trialText(trial) {
  const { check, agent, diagnostics } = trial
  const result = [check.verdict, `${number(agent.durationMs)} ms`]
  if (agent.status !== "exited") result.push(`agent ${agent.status}`)
  else if (agent.exitCode !== 0) result.push(`agent exit ${agent.exitCode}`)
  if (!diagnostics) result.push("trace unavailable")
  else if (diagnostics.findings.length) result.push(`${diagnostics.findings.length} finding${diagnostics.findings.length === 1 ? "" : "s"}`)
  return result.join(" · ")
}

function benchSummary(report) {
  const { pairedAttempts, baseline, candidate } = report.summary
  return [
    ["Checks passed", `${baseline.passed} of ${pairedAttempts}`, `${candidate.passed} of ${pairedAttempts}`],
    ["Median agent time", `${number(baseline.medianAgentMs)} ms`, `${number(candidate.medianAgentMs)} ms`],
    ["Observed file reads", number(baseline.observedFileReads), number(candidate.observedFileReads)],
    ["Observed input tokens", number(baseline.observedInputTokens), number(candidate.observedInputTokens)],
    ["Token samples", number(baseline.tokenSamples), number(candidate.tokenSamples)],
    ["Agent timeouts", number(baseline.timeouts), number(candidate.timeouts)],
  ]
}

function pairCounts({ summary }) {
  return `${summary.pairedAttempts} pairs · ${summary.improved} improved · ${summary.regressed} regressed · ${summary.unchanged} unchanged · ${summary.inconclusive} inconclusive`
}

export function textBenchmark(report) {
  const { name, variants, note, pairs } = report
  return [
    `Loop Watch benchmark · ${name}`, pairCounts(report),
    ...(note ? [note] : []),
    `${variants.baseline.label} → ${variants.candidate.label}`,
    ...benchSummary(report).map(([label, before, after]) => `${label} · ${before} → ${after}`),
    ...pairs.map((pair) => `${pair.task} #${pair.trial} · ${pair.outcome} · ${trialText(pair.baseline)} → ${trialText(pair.candidate)}`),
  ].join("\n")
}

export function htmlBenchmark(report) {
  const { name, variants, note, pairs, summary } = report
  const variant = (key) => `<th scope="col">${escape(variants[key].label)}<br><small>${agentLabels[variants[key].agent]}</small></th>`
  const row = ([label, ...cells]) => `<tr><th scope="row">${escape(label)}</th>${cells.map((cell) => `<td>${escape(cell)}</td>`).join("")}</tr>`
  const rows = pairs.map((pair) => {
    const cell = (trial) => {
      const evidence = trial.diagnostics?.findings.map((finding) =>
        `<small>${escape(findingTitles[finding.kind])} (line ${escape(finding.line)})</small>`).join("")
      return `<td><strong class="${trial.check.verdict}">${escape(trialText(trial))}</strong>${evidence ?? ""}</td>`
    }
    return `<tr><th scope="row">${escape(pair.task)} <small>Trial ${pair.trial}</small></th>${cell(pair.baseline)}${cell(pair.candidate)}<td>${escape(pair.outcome)}</td></tr>`
  }).join("\n")
  return page(`Loop Watch benchmark · ${name}`, `
<header><h1>${escape(name)}</h1><p class="${summary.regressed || summary.inconclusive ? "flag" : ""}">${escape(pairCounts(report))}</p>${note ? `<p>${escape(note)}</p>` : ""}</header>
<section class="comparison"><h2>Results</h2><div class="table-wrap" role="region" aria-label="Benchmark results" tabindex="0"><table><thead><tr><th scope="col">Measure</th>${variant("baseline")}${variant("candidate")}</tr></thead><tbody>${benchSummary(report).map(row).join("\n")}</tbody></table></div></section>
<section><h2>Individual trials</h2><div class="table-wrap" role="region" aria-label="Individual trials" tabindex="0"><table><thead><tr><th scope="col">Task</th>${variant("baseline")}${variant("candidate")}<th scope="col">Outcome</th></tr></thead><tbody>${rows}</tbody></table></div></section>
<footer><p>Each run starts from a fresh fixture. Check verdicts come from a separate verifier. Observed activity covers emitted events and may have different scopes across agents.</p></footer>`)
}
