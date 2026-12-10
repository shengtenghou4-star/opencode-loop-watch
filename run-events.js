import { shellReadPaths } from "./shell-read.js"

const editTools = new Set(["write", "edit", "apply_patch", "multiedit"])

function unwrapCodexCommand(display) {
  if (typeof display !== "string") return ""
  const shell = /^(?:"([^"]+)"|'([^']+)'|(\S+))[ \t]+(.+)$/.exec(display.trim())
  if (!shell) return display.trim()
  const executable = (shell[1] ?? shell[2] ?? shell[3]).split(/[\\/]/).at(-1)
  let payload
  if (/^(?:pwsh|powershell)(?:\.exe)?$/i.test(executable)) {
    payload = /^(?:-(?:NoProfile|NoLogo|NonInteractive)[ \t]+)*-(?:Command|c)[ \t]+(.+)$/i.exec(shell[4])?.[1]
  } else if (/^(?:bash|sh|zsh)(?:\.exe)?$/i.test(executable)) {
    payload = /^-(?:lc|c)[ \t]+(.+)$/.exec(shell[4])?.[1]
  }
  if (!payload) return display.trim()
  if (/^"[\s\S]*"$|^'[\s\S]*'$/.test(payload)) return payload.slice(1, -1)
  return payload
}

export function tokenUsage(input, output, cachedInput) {
  if (!Number.isSafeInteger(input) || !Number.isSafeInteger(output)) return
  return { input, output, cachedInput: Number.isSafeInteger(cachedInput) ? cachedInput : 0 }
}

export function codexEvent(event) {
  if (event.type === "thread.started" || event.type === "turn.started") return { kind: "start" }
  if (event.type === "turn.failed") return { kind: "finish", status: "failed" }
  if (event.type === "turn.completed") {
    const usage = event.usage ?? {}
    return { kind: "finish", status: "completed", usage: tokenUsage(usage.input_tokens, usage.output_tokens, usage.cached_input_tokens) }
  }
  if (event.type !== "item.completed") return
  const item = event.item
  if (item?.type === "file_change" && item.status === "completed" && item.changes?.length) return { kind: "edit" }
  if (item?.type !== "command_execution") return
  return {
    kind: "command",
    command: unwrapCodexCommand(item.command),
    output: item.aggregated_output,
    exit: item.exit_code,
    launchFailed: item.status === "failed" && item.exit_code == null,
  }
}

export function opencodeEvent(event) {
  if (event.type === "step_start") return { kind: "step" }
  if (event.type === "error") return { kind: "finish", status: "failed" }
  if (event.type === "step_finish") {
    const tokens = event.part?.tokens
    const ending = event.part?.reason === "stop" ? { kind: "finish", status: "model-stopped" } : { kind: "step" }
    if (!tokens) return ending
    // OpenCode V2 reports uncached input separately from its cache read/write counts.
    const cached = tokens.cache?.read ?? 0
    const input = (tokens.input ?? 0) + cached + (tokens.cache?.write ?? 0)
    return { ...ending, usage: tokenUsage(input, (tokens.output ?? 0) + (tokens.reasoning ?? 0), cached) }
  }
  if (event.type !== "tool_use") return
  const part = event.part
  const state = part?.state
  if (state?.status !== "completed") return
  if (editTools.has(part.tool)) return { kind: "edit" }
  if (part.tool === "read") {
    const { path, offset, limit } = state.input ?? {}
    if (typeof path === "string" && path && (offset ?? 1) === 1 && limit == null && typeof state.output === "string" && state.output.startsWith("Read file ")) {
      return { kind: "read", paths: [path], output: state.output }
    }
  }
  if (part.tool === "shell" || part.tool === "bash") {
    const metadata = state.metadata?.metadata ?? state.metadata
    if (metadata?.status === "running") return
    return { kind: "command", command: state.input?.command, output: state.output, exit: metadata?.exit }
  }
}

export function successfulShellReads(event) {
  return event.exit === 0 ? shellReadPaths({ command: event.command }) : []
}
