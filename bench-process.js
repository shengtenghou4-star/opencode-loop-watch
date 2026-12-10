import { spawn } from "node:child_process"
import { open } from "node:fs/promises"
import { performance } from "node:perf_hooks"

const windows = process.platform === "win32"

function stopTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  if (windows) {
    const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
    killer.once("error", () => child.kill("SIGKILL"))
    killer.once("exit", (code) => { if (code !== 0) child.kill("SIGKILL") })
  } else {
    try {
      process.kill(-child.pid, "SIGKILL")
    } catch (error) {
      if (error.code !== "ESRCH") child.kill("SIGKILL")
    }
  }
}

export async function runProcess(argv, { cwd, env, stdout, stderr, timeoutMs, signal }) {
  const started = performance.now()
  const files = []
  try {
    files.push(await open(stdout, "wx"))
    files.push(await open(stderr, "wx"))
    if (signal?.aborted) return { status: "canceled", exitCode: null, durationMs: 0 }
    const child = spawn(argv[0], argv.slice(1), {
      cwd, env, stdio: ["ignore", files[0].fd, files[1].fd], detached: !windows, windowsHide: true,
    })
    return await new Promise((resolve) => {
      let status = "exited"
      let launchError
      const stop = (reason) => {
        if (status !== "exited" || child.exitCode !== null || child.signalCode !== null) return
        status = reason
        stopTree(child)
      }
      const abort = () => stop("canceled")
      const timeout = setTimeout(() => stop("timed-out"), timeoutMs)
      signal?.addEventListener("abort", abort, { once: true })
      child.once("error", (error) => {
        status = "launch-error"
        launchError = error.code
      })
      child.once("close", (code, childSignal) => {
        clearTimeout(timeout)
        signal?.removeEventListener("abort", abort)
        resolve({
          status: childSignal && status === "exited" ? "terminated" : status,
          exitCode: code, durationMs: Math.round(performance.now() - started),
          ...(launchError ? { errorCode: launchError } : {}),
        })
      })
    })
  } finally {
    await Promise.all(files.map((file) => file.close()))
  }
}
