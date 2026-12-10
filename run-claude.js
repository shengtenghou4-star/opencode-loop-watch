import { tokenUsage } from "./run-events.js"

const writeTools = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"])
const commandTools = new Set(["Bash", "PowerShell"])

function toolResult(call, part, metadata) {
  if (call.name === "Read") {
    const { file_path: path, offset, limit } = call.input ?? {}
    const text = metadata?.file?.content
    if (part.is_error !== true && typeof path === "string" && path && (offset ?? 1) === 1 && limit == null &&
        metadata?.type === "text" && typeof text === "string") {
      return { kind: "read", paths: [path], output: text }
    }
  } else if (writeTools.has(call.name) && part.is_error !== true) {
    return { kind: "edit" }
  } else if (commandTools.has(call.name)) {
    const { command, run_in_background: background } = call.input ?? {}
    if (typeof command !== "string" || background || metadata?.interrupted) return
    const output = typeof part.content === "string" ? part.content : undefined
    // A denied or interrupted tool call need not carry a process exit code.
    const failure = part.is_error === true ? /^Exit code ([1-9]\d*)(?:\r?\n|$)/.exec(output ?? "") : null
    const success = part.is_error === false || (part.is_error == null && typeof metadata?.stdout === "string")
    const exit = success ? 0 : failure ? Number(failure[1]) : undefined
    return { kind: "command", command, output, exit }
  }
}

export function createClaudeAdapter() {
  const pending = new Map()
  const settled = new Set()

  return function claudeEvent(event) {
    // Child agents have separate progress and tool results.
    if (event.parent_tool_use_id != null) return
    if (event.type === "system" && event.subtype === "init") {
      pending.clear()
      settled.clear()
      return { kind: "start" }
    }
    if (event.type === "result") {
      pending.clear()
      const { input_tokens, output_tokens, cache_read_input_tokens = 0, cache_creation_input_tokens = 0 } = event.usage ?? {}
      return {
        kind: "finish",
        status: event.is_error || event.subtype !== "success" ? "failed" : "completed",
        usage: tokenUsage(input_tokens + cache_read_input_tokens + cache_creation_input_tokens, output_tokens, cache_read_input_tokens),
      }
    }
    const content = event.message?.content
    if (!Array.isArray(content)) return

    if (event.type === "assistant") {
      for (const item of content) {
        if (item?.type === "tool_use" && typeof item.id === "string" && !settled.has(item.id) &&
            (item.name === "Read" || writeTools.has(item.name) || commandTools.has(item.name))) {
          pending.set(item.id, item)
        }
      }
    }
    if (event.type === "user") {
      const results = content.filter((part) => part?.type === "tool_result")
      const metadata = results.length === 1 ? event.tool_use_result : undefined
      return results.flatMap((part) => {
        const call = pending.get(part.tool_use_id)
        if (!call) return []
        pending.delete(part.tool_use_id)
        settled.add(part.tool_use_id)
        const normalized = toolResult(call, part, metadata)
        return normalized ? [normalized] : []
      })
    }
  }
}
