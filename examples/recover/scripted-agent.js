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
if (mode === "clean" || (retrying && mode !== "always-stall" && (mode !== "needs-hint" || prompt.includes("Verified checkpoint hint")))) {
  writeFileSync("answer.json", '{"sum":9}\n', { flag: "wx" })
  tool("write", "answer.json", "Wrote answer")
} else if (mode === "silent") {
  await wait(60_000)
} else if (mode !== "premature-done" && mode !== "needs-hint") {
  for (let round = 0; round < 8; round++) {
    for (const path of ["input-a.txt", "input-b.txt"]) tool("read", path, `Read file ${path}\nFixture input`)
    await wait(180)
  }
}
console.log(JSON.stringify({ type: "step_finish", part: { reason: "stop" } }))
