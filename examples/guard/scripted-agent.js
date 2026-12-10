import { readFileSync } from "node:fs"
import { setTimeout as wait } from "node:timers/promises"

const rounds = process.argv[2] === "loop" ? 6 : 1
const emit = (type, part) => console.log(JSON.stringify({ type, part }))
emit("step_start")
for (let round = 0; round < rounds; round++) {
  for (const path of ["input.json", "notes.txt"]) {
    const content = readFileSync(new URL(`../bench/fixture/${path}`, import.meta.url), "utf8")
    emit("tool_use", {
      tool: "read", state: { status: "completed", input: { path }, output: `Read file ${path}\n${content}` },
    })
  }
  if (rounds > 1) await wait(180)
}
emit("step_finish", { reason: "stop" })
