import { open } from "node:fs/promises"
import { Readable } from "node:stream"
import { scanEvents } from "./run-input.js"
import { runProcess } from "./run-process.js"

async function* record(source, file) {
  for await (const chunk of source) {
    await file.writeFile(chunk)
    yield chunk
  }
}

export async function guard(argv, {
  agent, policy = "conservative", stopOn, timeoutMs, idleTimeoutMs, idleStartupTimeoutMs,
  trace, cwd, env, signal, onFinding, onFileChange, onSession, modelProgress, modelGenerationIdleMs,
}) {
  const file = trace === undefined ? null : await open(trace, "wx", 0o600)
  let diagnostics
  let trigger
  try {
    const execution = await runProcess(argv, {
      cwd, env, timeoutMs, idleTimeoutMs, idleStartupTimeoutMs, modelGenerationIdleMs, signal,
      async consumeStdout(source, stop, onActivity) {
        const input = file ? Readable.from(record(source, file), { objectMode: false }) : source
        diagnostics = await scanEvents(agent, input, (finding) => {
          const stopped = !trigger && stopOn.includes(finding.kind) && stop()
          if (stopped) trigger = finding
          onFinding?.(finding, stopped)
        }, policy, { onActivity, onSession, modelProgress, onFileChange: onFileChange && (() => onFileChange(stop)) })
      },
    })
    return {
      reportType: "loop-watch-guard", version: 1, agent,
      policy: { evidence: policy, stopOn, timeoutMs: timeoutMs ?? null }, execution, trigger: trigger ?? null,
      diagnostics: diagnostics?.activity.events ? diagnostics : null,
    }
  } finally {
    await file?.close()
  }
}
