import { spawn } from "node:child_process"
import { open } from "node:fs/promises"
import { join } from "node:path"
import { performance } from "node:perf_hooks"

const windows = process.platform === "win32"

function stopTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  if (windows) {
    const systemRoot = process.env.SystemRoot
    if (!systemRoot) {
      child.kill("SIGKILL")
      return
    }
    const killer = spawn(join(systemRoot, "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore", windowsHide: true,
    })
    return new Promise((resolve) => {
      killer.once("error", () => {
        child.kill("SIGKILL")
        resolve()
      })
      killer.once("close", (code) => {
        if (code !== 0) child.kill("SIGKILL")
        resolve()
      })
    })
  } else {
    try {
      process.kill(-child.pid, "SIGKILL")
    } catch (error) {
      if (error.code !== "ESRCH") child.kill("SIGKILL")
    }
  }
}

export async function runProcess(argv, {
  cwd, env, stdout, stderr, timeoutMs, idleTimeoutMs, idleStartupTimeoutMs = idleTimeoutMs, modelGenerationIdleMs,
  signal, consumeStdout, stdoutFd, quietStderr,
}) {
  const started = performance.now()
  let output
  let errors
  try {
    if (stdout) output = await open(stdout, "wx")
    if (stderr) errors = await open(stderr, "wx")
    if (signal?.aborted) return { status: "canceled", exitCode: null, durationMs: 0 }
    const child = spawn(argv[0], argv.slice(1), {
      cwd, env,
      stdio: [
        "ignore",
        output?.fd ?? (consumeStdout ? "pipe" : stdoutFd ?? "ignore"),
        errors?.fd ?? (quietStderr ? "ignore" : "inherit"),
      ],
      detached: !windows, windowsHide: true,
    })
    let status = "exited"
    let launchError
    let closed = false
    let stopping
    const inactivity = idleTimeoutMs == null ? null : { events: 0, lastActivityMs: null }
    let idleTimer
    let generationTimer
    const stop = (reason) => {
      if (closed || status !== "exited" || !child.pid) return false
      if (child.exitCode !== null || child.signalCode !== null) {
        if (reason === "stopped" || reason === "idle-timed-out") return false
        child.stdout?.destroy()
      } else {
        stopping = stopTree(child)
      }
      status = reason
      clearTimeout(idleTimer)
      clearTimeout(generationTimer)
      return true
    }
    const onIdle = () => stop("idle-timed-out")
    const onGenerationIdle = () => {
      if (stop("idle-timed-out")) inactivity.timeoutSource = "model-generation"
    }
    const markActivity = inactivity && ((source) => {
      if (closed || status !== "exited") return
      if (source === "model-ended") {
        clearTimeout(generationTimer)
        generationTimer = undefined
        return
      }
      if (source === "model-generation" && modelGenerationIdleMs) {
        inactivity.modelGenerationEvents = (inactivity.modelGenerationEvents ?? 0) + 1
        inactivity.lastModelGenerationMs = Math.round(performance.now() - started)
        if (generationTimer) generationTimer.refresh()
        else generationTimer = setTimeout(onGenerationIdle, modelGenerationIdleMs)
      }
      inactivity.lastActivityMs = Math.round(performance.now() - started)
      if (source === "model" || source === "model-generation") {
        inactivity.modelProgressEvents = (inactivity.modelProgressEvents ?? 0) + 1
      }
      if (inactivity.events++ === 0) {
        clearTimeout(idleTimer)
        idleTimer = setTimeout(onIdle, idleTimeoutMs)
      } else {
        idleTimer.refresh()
      }
    })
    const abort = () => stop("canceled")
    const timeout = timeoutMs == null ? undefined : setTimeout(() => stop("timed-out"), timeoutMs)
    if (inactivity) idleTimer = setTimeout(onIdle, idleStartupTimeoutMs)
    signal?.addEventListener("abort", abort, { once: true })
    const finished = new Promise((resolve) => {
      child.once("error", (error) => {
        status = "launch-error"
        launchError = error.code
      })
      child.once("close", (code, childSignal) => {
        closed = true
        clearTimeout(timeout)
        clearTimeout(idleTimer)
        clearTimeout(generationTimer)
        signal?.removeEventListener("abort", abort)
        resolve({
          status: childSignal && status === "exited" ? "terminated" : status,
          exitCode: code, durationMs: Math.round(performance.now() - started),
          ...(launchError ? { errorCode: launchError } : {}),
          ...(inactivity ? { inactivity } : {}),
        })
      })
    })
    try {
      const consumed = consumeStdout?.(child.stdout, () => stop("stopped"), markActivity)
      const [result] = await Promise.all([finished, consumed])
      return result
    } catch (error) {
      stop("output-error")
      child.stdout?.destroy()
      const result = await finished
      if (error.code === "ERR_STREAM_PREMATURE_CLOSE" && ["timed-out", "idle-timed-out", "canceled"].includes(result.status)) return result
      throw error
    } finally {
      await stopping
    }
  } finally {
    await Promise.all([output?.close(), errors?.close()])
  }
}
