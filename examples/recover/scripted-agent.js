import { existsSync, writeFileSync } from "node:fs"
import { setTimeout as wait } from "node:timers/promises"

const [prompt, mode] = process.argv.slice(2)
const retrying = prompt.includes("\n\nContinue this task in the current workspace.")
const tool = (name, path, output) => console.log(JSON.stringify({
  type: "tool_use", part: { tool: name, state: { status: "completed", input: { path }, output } },
}))
if (!existsSync("checkpoint.txt")) {
  writeFileSync("checkpoint.txt", "Inputs validated\n", { flag: "wx" })
  tool("write", "checkpoint.txt", "Wrote checkpoint")
}
const requiredCue = {
  "needs-hint": "Verified checkpoint hint",
  "needs-observation": "observed false; expected true",
}[mode]
if (mode === "clean" || mode === "late-proof" ||
    (retrying && mode !== "always-stall" && (!requiredCue || prompt.includes(requiredCue)))) {
  writeFileSync("answer.json", '{"sum":9}\n', { flag: "wx" })
  tool("write", "answer.json", "Wrote answer")
  if (mode === "late-proof") await wait(60_000)
} else if (mode === "silent") {
  await wait(60_000)
} else if (mode !== "premature-done" && !requiredCue) {
  for (let round = 0; round < 8; round++) {
    for (const path of ["input-a.txt", "input-b.txt"]) tool("read", path, `Read file ${path}\nFixture input`)
    await wait(180)
  }
}
console.log(JSON.stringify({ type: "step_finish", part: { reason: "stop" } }))
