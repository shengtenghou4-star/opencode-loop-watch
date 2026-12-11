import { watchReadLoops } from "./read-loop.js"

const recoveryMessage = "Continue the unfinished task in this session. Use the context and completed tool results already available. Avoid repeating the same reads or failed action. Make the smallest remaining change and verify the result."

function registerRecovery(ctx) {
  const session = ctx.client?.session
  const experimentalSession = ctx.client?.experimental?.session
  if (!ctx.keymap?.layer || !ctx.ui.router?.current || !session?.interrupt || !session?.prompt ||
      !experimentalSession?.wait || !ctx.data.session) return null

  const lifetime = new AbortController()
  const recovering = new Set()
  const toast = (message, variant, sessionID) => ctx.ui.toast.show({
    title: "Loop Watch", message, variant, duration: 8_000, sessionID,
  })

  async function run() {
    const route = ctx.ui.router.current()
    if (lifetime.signal.aborted) return
    if (route.type !== "session") {
      toast("Open the session you want to recover.", "warning")
      return
    }
    const { sessionID } = route
    if (recovering.has(sessionID)) return
    const running = ctx.data.session.status(sessionID) === "running"
    if (!running && !ctx.data.session.message.list(sessionID).some(({ type }) => type === "user")) {
      toast("This session has no task to continue.", "warning", sessionID)
      return
    }
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)])
    recovering.add(sessionID)
    try {
      if (running) {
        toast("Stopping the current turn…", "info", sessionID)
        const { interrupted } = await session.interrupt({ sessionID, resume: false }, { signal })
        signal.throwIfAborted()
        if (!interrupted) {
          toast("The turn already stopped. Run /loop-recover again if work is still unfinished.", "warning", sessionID)
          return
        }
        await experimentalSession.wait({ sessionID }, { signal })
      }
      signal.throwIfAborted()
      await session.prompt({ sessionID, text: recoveryMessage, delivery: "steer" }, { signal })
      signal.throwIfAborted()
      toast("Recovery sent to this session.", "success", sessionID)
    } catch {
      if (!lifetime.signal.aborted) {
        toast("OpenCode did not confirm recovery. Check the session before trying again.", "error", sessionID)
      }
    } finally {
      recovering.delete(sessionID)
    }
  }

  ctx.keymap.layer(() => ({
    mode: "global",
    commands: [{
      id: "loop-watch.recover", title: "Recover this session", group: "Loop Watch", palette: true,
      slash: { name: "loop-recover" }, run,
    }],
  }))
  return () => lifetime.abort()
}

export default {
  id: "loop-watch",
  setup(ctx) {
    const observe = watchReadLoops()
    const disposeRecovery = registerRecovery(ctx)
    const unlisten = ctx.data.listen(({ details }) => {
      const loop = observe(details)
      if (!loop) return

      const title = "Possible read loop"
      const observation = `Reread ${loop.files} files across ${loop.cycles} auto-compactions. No file changes observed.`
      const message = disposeRecovery ? `${observation} Use /loop-recover to continue this session.` : observation
      ctx.ui.toast.show({ title, message, variant: "warning", duration: 12_000, sessionID: loop.sessionID })
      if (ctx.attention) {
        void ctx.attention.notify({ title, message, notification: { when: "blurred" }, sound: false }).catch(() => {})
      }
    })
    return () => {
      disposeRecovery?.()
      unlisten()
    }
  },
}
