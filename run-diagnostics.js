import { createHash } from "node:crypto"
import { posix, win32 } from "node:path"
import { stripVTControlCharacters } from "node:util"
import { createClaudeAdapter } from "./run-claude.js"
import { codexEvent, opencodeEvent, successfulShellReads } from "./run-events.js"

const adapters = { codex: codexEvent, opencode: opencodeEvent }
const repetitions = 3
const maxCycleLength = 8
export const evidencePolicies = ["standard", "conservative"]

function fingerprint(text, test = false) {
  if (typeof text !== "string" || !text.trim()) return
  let stable = stripVTControlCharacters(text).replace(/\r\n/g, "\n")
  if (test) {
    stable = stable
      .replace(/^([ \t]*(?:#|ℹ)?[ \t]*duration_ms:?[ \t]+)\d+(?:\.\d+)?[ \t]*$/gm, "$1<duration>")
      .replace(/^([✖✔] .+?) \(\d+(?:\.\d+)?ms\)$/gm, "$1 (<duration>)")
  }
  return createHash("sha256").update(stable.trim()).digest("hex")
}

function testRunner(command) {
  if (!command || /[\r\n|;&<>]/.test(command)) return
  const invocation = /^(npm(?:\.cmd)?|pnpm(?:\.cmd)?|yarn(?:\.cmd)?|bun(?:\.exe)?|go(?:\.exe)?|cargo(?:\.exe)?)\s+test(?:\s|$)/i.exec(command)
  if (invocation) return `${invocation[1].toLowerCase().replace(/\.(?:cmd|exe)$/, "")} test`
  if (/^node(?:\.exe)?\s+--test(?:\s|$)/i.test(command)) return "node --test"
  if (/^(?:python(?:3|\.exe)?\s+-m\s+)?pytest(?:\.exe)?(?:\s|$)/i.test(command)) return "pytest"
}

function pathKey(path) {
  return /^[a-z]:[\\/]|^\\\\/i.test(path) ? win32.normalize(path).toLowerCase() : posix.normalize(path)
}

function repeatedCycle(window) {
  const end = window.length
  for (let width = 2; width <= maxCycleLength && width * repetitions <= end; width++) {
    const cycle = window.slice(-width)
    const start = end - width * repetitions
    if (!window.slice(start, end - width).every((read, index) => read.path === cycle[index % width].path &&
        read.digest === cycle[index % width].digest)) continue
    const files = new Set(cycle.map((read) => read.path)).size
    if (files >= 2) return files
  }
  return 0
}

export function createRunDiagnostics(agent, policy = "standard", onFileChange) {
  const adapt = agent === "claude" ? createClaudeAdapter() : adapters[agent]
  const conservative = policy === "conservative"
  const findings = []
  const sinceProgress = { reads: new Map(), failures: new Map(), launches: new Map(), alerted: new Set() }
  const readWindow = []
  const activity = { events: 0, fileReads: 0, fileChanges: 0, commands: 0, failedTests: 0, launchFailures: 0 }
  let usage
  let status = "unknown"
  let line
  let session

  function reset() {
    for (const item of Object.values(sinceProgress)) item.clear()
    readWindow.length = 0
  }

  function flag(kind, evidence) {
    if (sinceProgress.alerted.has(kind)) return
    sinceProgress.alerted.add(kind)
    const finding = { kind, line, ...evidence }
    findings.push(finding)
    return finding
  }

  function reads(paths, output) {
    const digest = fingerprint(output)
    if (conservative) {
      sinceProgress.failures.clear()
      sinceProgress.launches.clear()
      const entries = [...new Set(paths.map(pathKey))]
      activity.fileReads += entries.length
      if (!digest) {
        readWindow.length = 0
        return
      }
      for (const path of entries) {
        readWindow.push({ path, digest })
        if (readWindow.length > maxCycleLength * repetitions) readWindow.shift()
      }
      const files = repeatedCycle(readWindow)
      return files >= 2 ? flag("repeated-file-reads", { files, runs: repetitions }) : undefined
    }
    for (const path of new Set(paths)) {
      const key = pathKey(path)
      activity.fileReads++
      if (!digest) continue
      const previous = sinceProgress.reads.get(key)
      sinceProgress.reads.set(key, { digest, count: previous?.digest === digest ? previous.count + 1 : 1 })
    }
    const repeatedFiles = [...sinceProgress.reads.values()].filter((entry) => entry.count >= repetitions).length
    if (repeatedFiles >= 2) return flag("repeated-file-reads", { files: repeatedFiles, runs: repetitions })
  }

  function record(event, sourceLine) {
    line = sourceLine
    activity.events++
    if (event.usage) {
      usage ??= { input: 0, output: 0, cachedInput: 0 }
      for (const key of Object.keys(usage)) usage[key] += event.usage[key]
    }
    if (event.kind === "start" || event.kind === "edit") {
      reset()
      if (event.kind === "edit") {
        activity.fileChanges++
        onFileChange?.()
      }
      if (event.kind === "start") status = "unknown"
    }
    if (event.kind === "finish") {
      status = event.status
      reset()
    }
    if (event.kind === "read") return reads(event.paths, event.output)
    if (event.kind !== "command") return

    activity.commands++
    const command = typeof event.command === "string" ? event.command.trim() : ""
    const paths = event.launchFailed ? [] : successfulShellReads(event)
    const key = createHash("sha256").update(command).digest("hex")
    if (conservative) {
      if (paths.length) return reads(paths, event.output)
      readWindow.length = 0
      if (event.launchFailed || !Number.isInteger(event.exit) || !sinceProgress.failures.has(key)) sinceProgress.failures.clear()
      if (!event.launchFailed || !sinceProgress.launches.has(key)) sinceProgress.launches.clear()
    }
    if (!command) return
    if (event.launchFailed) {
      activity.launchFailures++
      const launches = (sinceProgress.launches.get(key) ?? 0) + 1
      sinceProgress.launches.set(key, launches)
      if (launches >= repetitions) return flag("repeated-launch-failure", { runs: launches })
      return
    }
    sinceProgress.launches.delete(key)
    if (paths.length) return reads(paths, event.output)

    const runner = testRunner(command)
    if (!runner || !Number.isInteger(event.exit)) return
    if (event.exit === 0) {
      sinceProgress.failures.delete(key)
      return
    }
    activity.failedTests++
    const digest = fingerprint(event.output, true)
    const previous = sinceProgress.failures.get(key)
    const count = digest && previous?.digest === digest && previous.exit === event.exit ? previous.count + 1 : 1
    sinceProgress.failures.set(key, { digest, count, exit: event.exit })
    if (count >= repetitions) return flag("repeated-test-failure", { runner, runs: count, exitCode: event.exit })
  }

  function observe(raw, sourceLine) {
    if (conservative && agent === "opencode" && typeof raw.sessionID === "string") {
      if (session !== undefined && session !== raw.sessionID) reset()
      session = raw.sessionID
    }
    const converted = adapt(raw)
    if (!converted) return []
    const events = Array.isArray(converted) ? converted : [converted]
    return events.map((event) => record(event, sourceLine)).filter(Boolean)
  }

  return { observe, report: () => ({ agent, status, activity, usage, findings }) }
}
