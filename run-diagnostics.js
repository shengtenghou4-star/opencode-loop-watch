import { createHash } from "node:crypto"
import { posix, win32 } from "node:path"
import { stripVTControlCharacters } from "node:util"
import { createClaudeAdapter } from "./run-claude.js"
import { codexEvent, opencodeEvent, successfulShellReads } from "./run-events.js"

const adapters = { codex: codexEvent, opencode: opencodeEvent }
const repetitions = 3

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

export function createRunDiagnostics(agent) {
  const adapt = agent === "claude" ? createClaudeAdapter() : adapters[agent]
  const findings = []
  const sinceProgress = { reads: new Map(), failures: new Map(), launches: new Map(), alerted: new Set() }
  const activity = { events: 0, fileReads: 0, fileChanges: 0, commands: 0, failedTests: 0, launchFailures: 0 }
  let usage
  let status = "unknown"
  let line

  function reset() {
    for (const item of Object.values(sinceProgress)) item.clear()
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
    for (const path of new Set(paths)) {
      const key = /^[a-z]:[\\/]|^\\\\/i.test(path) ? win32.normalize(path).toLowerCase() : posix.normalize(path)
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
      if (event.kind === "edit") activity.fileChanges++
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
    if (!command) return
    const key = createHash("sha256").update(command).digest("hex")
    if (event.launchFailed) {
      activity.launchFailures++
      const launches = (sinceProgress.launches.get(key) ?? 0) + 1
      sinceProgress.launches.set(key, launches)
      if (launches >= repetitions) return flag("repeated-launch-failure", { runs: launches })
      return
    }
    sinceProgress.launches.delete(key)
    const paths = successfulShellReads(event)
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
    const converted = adapt(raw)
    if (!converted) return []
    const events = Array.isArray(converted) ? converted : [converted]
    return events.map((event) => record(event, sourceLine)).filter(Boolean)
  }

  return { observe, report: () => ({ agent, status, activity, usage, findings }) }
}
