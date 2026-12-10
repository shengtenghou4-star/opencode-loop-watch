import { createReadStream } from "node:fs"
import { createInterface } from "node:readline"
import { isAgentActivity } from "./run-activity.js"
import { createRunDiagnostics } from "./run-diagnostics.js"

export const agentLabels = { codex: "Codex", opencode: "OpenCode", claude: "Claude Code" }
export const agents = Object.keys(agentLabels)

export async function inspectRun(agent, path, onFinding, policy) {
  const input = path ? createReadStream(path, { encoding: "utf8" }) : process.stdin
  const report = await scanEvents(agent, input, onFinding, policy)
  if (!report.activity.events) throw new Error(`No supported ${agent} events found. Check the selected agent and its JSONL output flag.`)
  return report
}

export async function scanEvents(agent, input, onFinding, policy, { onFileChange, onActivity, onSession, modelProgress } = {}) {
  const lines = createInterface({ input, crlfDelay: Infinity })
  const diagnostics = createRunDiagnostics(agent, policy, onFileChange)
  let ignoredLines = 0
  let modelUnits = 0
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
    if (modelProgress && raw.type === "loop-watch.model-progress") {
      if (Number.isSafeInteger(raw.processed) && raw.processed > modelUnits) {
        modelUnits = raw.processed
        onActivity?.(raw.phase === "generation" ? "model-generation" : "model")
      }
      continue
    }
    if (modelProgress && raw.type === "loop-watch.model-response-ended") {
      if (modelUnits > 0 && raw.processed === modelUnits) onActivity?.("model-ended")
      continue
    }
    if (onSession && agent === "opencode" && raw.type === "step_start" &&
        typeof raw.sessionID === "string" && /^ses_[A-Za-z0-9_-]{1,120}$/.test(raw.sessionID)) onSession(raw.sessionID)
    for (const finding of diagnostics.observe(raw, line)) onFinding?.(finding)
    if (onActivity && isAgentActivity(agent, raw)) onActivity()
  }
  return { ...diagnostics.report(), ignoredLines }
}
