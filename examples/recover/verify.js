import { readFileSync } from "node:fs"

try {
  const data = JSON.parse(readFileSync("answer.json", "utf8"))
  process.exitCode = Number(data?.sum !== 9 || readFileSync("checkpoint.txt", "utf8") !== "Inputs validated\n")
} catch (error) {
  process.exitCode = error.code === "ENOENT" || error instanceof SyntaxError ? 1 : 2
}
