import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { evaluate } from "../run-evaluate.js"

const manifest = fileURLToPath(new URL("../examples/evaluate/manifest.json", import.meta.url))
const cli = fileURLToPath(new URL("../run-watch.js", import.meta.url))

test("the replay suite measures missed loops and false stops on the same traces", async () => {
  const report = await evaluate(manifest)
  assert.deepEqual(report.summary, {
    standard: { loopsCaught: 12, loopsMissed: 0, falseStops: 7, healthyAllowed: 7 },
    conservative: { loopsCaught: 10, loopsMissed: 2, falseStops: 1, healthyAllowed: 13 },
  })
  assert.equal(report.cases.filter(({ origin }) => origin === "recorded").length, 6)
  const progress = report.cases.find(({ id }) => id === "OpenCode rereads while opening new phase files")
  assert.equal(progress.policies.standard.trigger.kind, "repeated-file-reads")
  assert.equal(progress.policies.conservative.trigger, null)
  const loop = report.cases.find(({ id }) => id === "Compaction rereads (#68563)")
  assert.equal(loop.policies.conservative.trigger.files, 3)
})

test("evaluate renders a shareable report through the CLI", () => {
  const result = spawnSync(process.execPath, [cli, "evaluate", manifest, "--format", "html"], { encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /26 labeled traces/)
  assert.match(result.stdout, /Healthy runs stopped<\/th><td>7<\/td><td>1<\/td>/)
  assert.doesNotMatch(result.stdout, /recorded-opencode-progress\.jsonl/)
})
