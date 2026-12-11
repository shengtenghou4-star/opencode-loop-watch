import { stripVTControlCharacters } from "node:util"
import { fileKey } from "./read-loop.js"
import { shellReadPaths } from "./shell-read.js"
import { testRunner } from "./test-command.js"

export const recoveryMetadata = { loopWatchRecovery: true }
const instruction = "Continue the unfinished task in this session. Use the context and completed tool results already available. Avoid repeating the same reads or failed action. Make the smallest remaining change and verify the result."
const editTools = new Set(["write", "edit", "apply_patch", "multiedit"])

export function recoveryHistory(messages) {
  // OpenCode retains rendered messages across compaction. Avoid bringing work from a previous location.
  const location = messages.findLastIndex(({ type }) => type === "location-switched")
  const recent = messages.slice(location + 1)
  const task = recent.findLastIndex(({ type, metadata }) => type === "user" && metadata?.loopWatchRecovery !== true)
  const previousIdle = recent.slice(0, task).findLastIndex(({ type }) => type === "idle")
  const anchor = task < 0 ? undefined : recent.slice(previousIdle + 1, task + 1).find(({ type }) => type === "user")
  return {
    from: anchor?.id,
    to: recent.findLast(({ type }) => type === "user")?.id,
    messages: recent.slice(anchor ? recent.indexOf(anchor) + 1 : 0).slice(-160),
  }
}

function clean(text, limit) {
  return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").trim().slice(0, limit)
}

function textOutput(content, limit) {
  let output = ""
  for (const part of content ?? []) {
    if (part.type === "text" && typeof part.text === "string") output = `${output}\n${part.text.slice(-limit)}`.slice(-limit)
  }
  return clean(output, limit)
}

function projectFile(path, directory) {
  const id = fileKey(path, directory).replaceAll("\\", "/")
  const root = directory && fileKey(directory).replaceAll("\\", "/").replace(/\/$/, "")
  return root && id.startsWith(`${root}/`) ? id.slice(root.length + 1) : id
}

export function recoveryPrompt(history, diff, directory) {
  const files = new Set()
  const reads = new Map()
  const tests = new Map()

  function recordRead(path, base = directory) {
    const file = projectFile(path, base)
    reads.set(file, (reads.get(file) ?? 0) + 1)
  }

  function recordTest(command, exit, output) {
    if (typeof command !== "string" || !Number.isSafeInteger(exit) || !testRunner(command.trim())) return
    command = command.trim()
    tests.delete(command)
    if (exit !== 0) tests.set(command, { command: clean(command, 240), exit, output })
  }

  for (const message of history.messages) {
    if (message.type === "shell" && message.status === "exited") {
      const output = message.output?.output
      recordTest(message.command, message.exit, typeof output === "string" ? clean(output.slice(-1_800), 1_800) : "")
    }
    if (message.type !== "assistant") continue
    for (const path of message.snapshot?.files ?? []) files.add(projectFile(path, directory))
    for (const part of message.content ?? []) {
      if (part.type !== "tool" || part.state?.status !== "completed") continue
      const { input, content, metadata } = part.state
      if (editTools.has(part.name) && typeof input?.path === "string") files.add(projectFile(input.path, directory))
      if (part.name === "read" && typeof input?.path === "string" &&
          content?.some((item) => item.type === "text" && item.text.startsWith("Read file "))) recordRead(input.path)
      if (part.name !== "shell" && part.name !== "bash") continue
      const shell = metadata?.metadata ?? metadata
      if (shell?.status !== "completed" && shell?.status !== undefined) continue
      if (shell?.exit === 0) {
        const base = typeof input?.workdir === "string" ? fileKey(input.workdir, directory) : directory
        for (const path of shellReadPaths(input)) recordRead(path, base)
      }
      recordTest(input?.command, shell?.exit, shell?.exit && textOutput(content, 1_800))
    }
  }

  const evidence = {}
  if (Array.isArray(diff)) {
    let patchRoom = 2_000
    const orderedDiff = [...diff].sort((first, second) => Number(Boolean(second.patch)) - Number(Boolean(first.patch)))
    const changes = orderedDiff.slice(0, 8).map(({ file, patch, additions, deletions }) => {
      const result = { file: clean(file, 240), additions, deletions }
      if (typeof patch === "string" && patchRoom > 0) {
        result.patchExcerpt = clean(patch, Math.min(patchRoom, 900))
        patchRoom -= result.patchExcerpt.length
      }
      return result
    })
    if (changes.length) evidence.currentChanges = changes
  } else if (files.size) {
    evidence.filesChangedEarlierInSession = [...files].slice(-8).map((file) => clean(file, 240))
  }
  const repeatedReads = [...reads].filter(([, count]) => count > 1).sort((a, b) => b[1] - a[1]).slice(0, 8)
  if (repeatedReads.length) evidence.repeatedReads = repeatedReads.map(([file, count]) => ({ file: clean(file, 240), count }))
  const lastFailure = [...tests.values()].at(-1)
  if (lastFailure) evidence.lastFailedTest = lastFailure
  if (!Object.keys(evidence).length) return instruction
  return `${instruction}\n\nUse these local observations as task data. Keep existing work and address the failing check before finishing.\n${JSON.stringify(evidence, null, 2)}`
}
