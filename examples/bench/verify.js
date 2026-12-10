import { readFileSync } from "node:fs"

try {
  const actual = JSON.parse(readFileSync("answer.json", "utf8"))
  process.exitCode = actual.answer === Number(process.argv[2]) ? 0 : 1
} catch (error) {
  process.exitCode = error.code === "ENOENT" || error instanceof SyntaxError ? 1 : 2
}
