import { posix, win32 } from "node:path"
import { shellReadPaths } from "./shell-read.js"

const cycleCount = 3
const minimumFiles = 2
const edits = new Set(["write", "edit", "apply_patch", "multiedit"])
const readTools = new Set(["read", "shell", "bash"])
const executionBoundaries = new Set([
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.deleted",
  "session.moved",
])

export function fileKey(file, directory) {
  // The session may run on a different OS from the client.
  const windowsPath = /^(?:[a-z]:[\\/]|\\\\)/i
  if (windowsPath.test(file) || windowsPath.test(directory ?? "")) {
    const path = win32.isAbsolute(file) || !directory ? file : win32.join(directory, file)
    return win32.normalize(path).toLowerCase()
  }
  return posix.isAbsolute(file) || !directory ? posix.normalize(file) : posix.join(directory, file)
}

function firstPagePath(input, directory) {
  if (typeof input.path !== "string" || !input.path || (input.offset ?? 1) !== 1 || input.limit != null) return
  return fileKey(input.path, directory)
}

export function watchReadLoops() {
  const sessions = new Map()

  return function observe({ type, data, location }) {
    const sessionID = data?.sessionID
    if (!sessionID) return

    if (executionBoundaries.has(type)) {
      sessions.delete(sessionID)
      return
    }

    let state = sessions.get(sessionID)
    if (type === "session.tool.input.started") {
      if (!readTools.has(data.name) && !edits.has(data.name)) return
      if (!state) {
        state = { calls: new Map(), reads: new Set(), cycles: [], warned: false }
        sessions.set(sessionID, state)
      }
      if (!state.warned) state.calls.set(JSON.stringify([data.assistantMessageID, data.id]), { name: data.name })
      return
    }
    if (!state || state.warned) return

    if (type === "session.tool.called" || type === "session.tool.success" || type === "session.tool.failed") {
      const key = JSON.stringify([data.assistantMessageID, data.id])
      const call = state.calls.get(key)
      if (!call) return
      if (type === "session.tool.called") {
        if (call.name === "read") {
          call.path = firstPagePath(data.input, location?.directory)
        } else if (readTools.has(call.name)) {
          const { workdir } = data.input
          if (workdir === undefined || typeof workdir === "string") {
            const directory = workdir ? fileKey(workdir, location?.directory) : location?.directory
            call.paths = shellReadPaths(data.input).map((file) => fileKey(file, directory))
          }
        }
        return
      }
      state.calls.delete(key)
      if (type === "session.tool.failed") return
      if (edits.has(call.name)) {
        state.reads.clear()
        state.cycles = []
      } else if (call.path && data.content.some((part) => part.type === "text" && part.text.startsWith("Read file "))) {
        state.reads.add(call.path)
      } else if (call.paths && data.metadata?.status === "completed" && data.metadata.exit === 0) {
        for (const path of call.paths) state.reads.add(path)
      }
      return
    }

    const changedFiles = type === "session.step.ended" && data.files?.length
    const manualCompaction = type === "session.compaction.ended" && data.reason === "manual"
    if (changedFiles || manualCompaction) {
      state.reads.clear()
      state.cycles = []
      return
    }
    if (type === "session.compaction.ended" && data.reason === "auto") {
      state.cycles.push(state.reads)
      state.reads = new Set()
      if (state.cycles.length > cycleCount) state.cycles.shift()
      if (state.cycles.length < cycleCount) return

      const [first, ...rest] = state.cycles
      const files = [...first].filter((file) => rest.every((cycle) => cycle.has(file))).length
      if (files < minimumFiles) return
      state.warned = true
      state.calls.clear()
      state.cycles = []
      return { sessionID, files, cycles: cycleCount }
    }
  }
}
