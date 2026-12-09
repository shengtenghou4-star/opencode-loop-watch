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

const displayStatus = { completed: "Turn completed", failed: "Run reported an error", "model-stopped": "Model stopped", unknown: "No final status reported" }
const titles = { "repeated-file-reads": "Repeated file reads", "repeated-test-failure": "Repeated test failure", "repeated-launch-failure": "Repeated launch failure" }

function escape(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char])
}

export function htmlReport(report) {
  const { activity, findings, usage } = report
  const overview = [["File reads", activity.fileReads], ["File change events", activity.fileChanges], ["Commands", activity.commands]]
  if (usage) overview.push(["Observed input tokens", usage.input])
  const metrics = overview.map(([label, count]) => `<div><strong>${count.toLocaleString("en-US")}</strong><span>${label}</span></div>`).join("\n")
  const timeline = findings.map((finding) => `<li><span class="line">Line ${escape(finding.line)}</span><div><h3>${titles[finding.kind]}</h3><p>${escape(detail(finding))}</p></div></li>`).join("\n")
  const usageLabel = report.agent === "opencode" ? "Token counts cover the steps present in the OpenCode stream." : "Token counts are summed from completed Codex turns."
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Loop Watch · ${escape(report.agent)} run report</title>
<style>
:root{color-scheme:dark;--paper:#0d1623;--panel:#172435;--border:#30445a;--ink:#f4f7fb;--muted:#b4c4d7;--signal:#ffd489;--accent:#97e9c0}
*{box-sizing:border-box}body{font:16px/1.6 system-ui,sans-serif;margin:0;background:var(--paper);color:var(--ink)}
main{max-width:960px;margin:auto;padding:48px 28px 28px}header{padding-bottom:22px;border-bottom:1px solid var(--border)}
h1,h2,h3,p{margin:0}h1{font-size:clamp(30px,5vw,48px);line-height:1.16;letter-spacing:-.04em}header p,footer{color:var(--muted)}header p{margin-top:10px}
.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin:26px 0}
.metrics div{padding:16px 18px;border:1px solid var(--border);border-radius:10px;background:var(--panel)}.metrics strong,.metrics span{display:block}.metrics strong{font-size:27px;line-height:1.1;color:var(--accent);font-variant-numeric:tabular-nums}.metrics span{margin-top:7px;color:var(--muted)}
h2{font-size:23px}.timeline{list-style:none;margin:14px 0 0;padding:0;border-top:1px solid var(--border)}
.timeline li{display:flex;align-items:baseline;gap:18px;padding:15px 0;border-bottom:1px solid var(--border)}.line{color:var(--signal);font:14px ui-monospace,monospace;white-space:nowrap}h3{font-size:17px}.timeline p{color:var(--muted);margin-top:4px}footer{margin-top:24px;font-size:14px}.empty{color:var(--accent);margin-top:12px}
@media(max-width:500px){main{padding:28px 18px}.timeline li{display:block}.line{display:block;margin-bottom:5px}}
</style></head>
<body><main>
<header><h1>Loop Watch run report</h1><p>${escape(report.agent === "codex" ? "Codex" : "OpenCode")} · ${escape(displayStatus[report.status] ?? report.status)}</p></header>
<section class="metrics" aria-label="Run activity">${metrics}</section>
<section><h2>${findings.length} ${findings.length === 1 ? "finding" : "findings"}</h2>${timeline ? `<ol class="timeline">${timeline}</ol>` : '<p class="empty">No monitored patterns detected.</p>'}</section>
<footer><p>${usage ? escape(usageLabel) + " " : ""}Prompts, paths, command arguments, and tool output are excluded.</p></footer>
</main></body></html>`
}
