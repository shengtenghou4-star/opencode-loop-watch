import { watchReadLoops } from "./read-loop.js"

export default {
  id: "loop-watch",
  setup(ctx) {
    const observe = watchReadLoops()
    return ctx.data.listen(({ details }) => {
      const loop = observe(details)
      if (!loop) return

      const title = "Possible read loop"
      const message = `Reread ${loop.files} files across ${loop.cycles} auto-compactions. No file changes observed.`
      ctx.ui.toast.show({ title, message, variant: "warning", duration: 12_000, sessionID: loop.sessionID })
      if (ctx.attention) {
        void ctx.attention.notify({ title, message, notification: { when: "blurred" }, sound: false }).catch(() => {})
      }
    })
  },
}
