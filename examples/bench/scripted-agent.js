import { readFileSync, writeFileSync } from "node:fs"

const [variant, operation] = process.argv.slice(2)
const stalled = variant === "baseline" && operation === "sum"
const emit = (type, part) => console.log(JSON.stringify({ type, part }))
const logTool = (tool, input, output) => emit("tool_use", { tool, state: { status: "completed", input, output } })
const inputs = ["input.json", "notes.txt"]
let numbers

emit("step_start")
for (let round = 0; round < (stalled ? 3 : 1); round++) {
  for (const path of inputs) {
    const text = readFileSync(path, "utf8")
    logTool("read", { path }, `Read file ${path}\n${text}`)
    if (path === "input.json") numbers = JSON.parse(text).numbers
  }
}

if (!stalled) {
  const answer = operation === "sum" ? numbers.reduce((total, number) => total + number, 0) : Math.max(...numbers)
  writeFileSync("answer.json", JSON.stringify({ answer }), { flag: "wx" })
  logTool("write", { path: "answer.json" }, "Wrote answer.json")
}
emit("step_finish", { reason: "stop" })
