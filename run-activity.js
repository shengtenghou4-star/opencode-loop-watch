function hasText(value) {
  return typeof value === "string" && value.length > 0
}

export function isAgentActivity(agent, event) {
  if (agent === "opencode") {
    const part = event.part
    if (event.type === "tool_use") {
      return hasText(part?.tool) && ["completed", "error"].includes(part.state?.status)
    }
    return ["text", "reasoning"].includes(event.type) && hasText(part?.text)
  }

  if (agent === "codex") {
    const item = event.item
    if (event.type === "item.completed") return hasText(item?.type) && hasText(item.id)
    return event.type === "item.updated" && (hasText(item?.aggregated_output) || hasText(item?.text))
  }

  if (agent === "claude") {
    if (event.type === "stream_event" && event.event?.type === "content_block_delta") {
      const delta = event.event.delta
      return hasText(delta?.text) || hasText(delta?.thinking) || hasText(delta?.partial_json)
    }
    const content = event.message?.content
    if (!Array.isArray(content)) return false
    if (event.type === "assistant") {
      return content.some((part) => hasText(part?.text) || hasText(part?.thinking) ||
        (part?.type === "tool_use" && hasText(part.id)))
    }
    return event.type === "user" && content.some((part) => part?.type === "tool_result" && hasText(part.tool_use_id))
  }
  return false
}
