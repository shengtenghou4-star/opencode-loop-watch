import { cp, copyFile, lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { expandArguments } from "./bench-config.js"
import { runProcess } from "./bench-process.js"
import { inspectRun } from "./run-input.js"

async function copyFixture(source, workspace) {
  await cp(source, workspace, {
    recursive: true, force: false, errorOnExist: true,
    async filter(path) {
      if (basename(path).toLowerCase() === ".git") return false
      if ((await lstat(path)).isSymbolicLink()) throw new Error(`Fixture symlinks are not copied: ${path}`)
      return true
    },
  })
}

async function runTrial(config, task, variant, { temp, signal, artifactRoot, id }) {
  const scratch = await mkdtemp(join(temp, "loop-watch-bench-"))
  const workspace = join(scratch, "workspace")
  const logs = {
    agent: join(scratch, "agent.jsonl"), agentError: join(scratch, "agent.stderr"),
    verify: join(scratch, "check.stdout"), verifyError: join(scratch, "check.stderr"),
  }
  const variables = { suite: config.directory, workspace, prompt: task.prompt }
  try {
    signal?.throwIfAborted()
    await copyFixture(task.fixture, workspace)
    const agent = await runProcess(expandArguments(variant.argv, variables), {
      cwd: workspace, env: { ...process.env, ...variant.env }, stdout: logs.agent, stderr: logs.agentError,
      timeoutMs: config.timeoutMs, signal,
    })
    signal?.throwIfAborted()

    const check = await runProcess(expandArguments(task.verify, variables), {
      cwd: workspace, stdout: logs.verify, stderr: logs.verifyError, timeoutMs: config.verifyTimeoutMs, signal,
    })
    signal?.throwIfAborted()
    const diagnostic = await inspectRun(variant.agent, logs.agent).catch(() => null)
    const verified = check.status !== "exited" ? "inconclusive"
      : check.exitCode === 0 ? "passed" : check.exitCode === 1 ? "failed" : "inconclusive"

    if (artifactRoot) {
      const folder = join(artifactRoot, id)
      await mkdir(folder)
      await Promise.all(Object.values(logs).map((path) => copyFile(path, join(folder, basename(path)))))
    }

    return {
      agent, check: { ...check, verdict: verified }, diagnostics: diagnostic,
      ...(artifactRoot ? { artifacts: id } : {}),
    }
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  }
}

function classify({ baseline, candidate }) {
  const usable = [baseline, candidate].every((trial) => trial.diagnostics &&
    ["exited", "timed-out"].includes(trial.agent.status) && trial.check.verdict !== "inconclusive")
  if (!usable) return "inconclusive"
  if (baseline.check.verdict === candidate.check.verdict) return "unchanged"
  return candidate.check.verdict === "passed" ? "improved" : "regressed"
}

function median(values) {
  const ordered = values.toSorted((a, b) => a - b)
  const middle = Math.floor(ordered.length / 2)
  return ordered.length % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2
}

function summarizeTrials(pairs, side) {
  const trials = pairs.map((pair) => pair[side])
  const diagnostics = trials.flatMap((trial) => trial.diagnostics ? [trial.diagnostics] : [])
  const usage = diagnostics.flatMap(({ usage }) => usage ? [usage.input] : [])
  return {
    passed: trials.filter((trial) => trial.check.verdict === "passed").length,
    failed: trials.filter((trial) => trial.check.verdict === "failed").length,
    medianAgentMs: median(trials.map((trial) => trial.agent.durationMs)),
    observedFileReads: diagnostics.length ? diagnostics.reduce((total, trial) => total + trial.activity.fileReads, 0) : null,
    observedInputTokens: usage.length ? usage.reduce((total, value) => total + value, 0) : null,
    tokenSamples: usage.length,
    timeouts: trials.filter((trial) => trial.agent.status === "timed-out").length,
  }
}

export async function benchmark(config, { signal, artifacts } = {}) {
  const temp = await realpath(tmpdir())
  let artifactRoot
  if (artifacts) {
    await mkdir(resolve(artifacts), { recursive: true })
    artifactRoot = await mkdtemp(join(await realpath(resolve(artifacts)), "loop-watch-bench-"))
  }
  const pairs = []
  for (const task of config.tasks) {
    for (let trial = 1; trial <= config.repeat; trial++) {
      const pair = { task: task.id, trial }
      const order = trial % 2 ? ["baseline", "candidate"] : ["candidate", "baseline"]
      for (const side of order) {
        pair[side] = await runTrial(config, task, config.variants[side], {
          temp, signal, artifactRoot, id: `${String(pairs.length + 1).padStart(3, "0")}-${side}`,
        })
      }
      pair.outcome = classify(pair)
      pairs.push(pair)
    }
  }

  const summary = { pairedAttempts: pairs.length, improved: 0, regressed: 0, unchanged: 0, inconclusive: 0 }
  for (const pair of pairs) summary[pair.outcome]++
  for (const side of ["baseline", "candidate"]) summary[side] = summarizeTrials(pairs, side)
  const variants = Object.fromEntries(Object.entries(config.variants).map(([side, { label, agent }]) => [side, { label, agent }]))
  return {
    reportType: "loop-watch-benchmark", version: 1, name: config.name, note: config.note,
    repeat: config.repeat, variants, summary, pairs,
    ...(artifactRoot ? { artifactFolder: basename(artifactRoot) } : {}),
  }
}
