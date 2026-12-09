import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { createRunDiagnostics } from "../run-diagnostics.js"

const cli = fileURLToPath(new URL("../run-watch.js", import.meta.url))

const codexCommand = (command, output, exit = 0) => ({ type: "item.completed", item: {
  type: "command_execution", command, aggregated_output: output, exit_code: exit, status: exit === 0 ? "completed" : "failed",
} })
const openCodeShell = (command, output, exit) => ({ type: "tool_use", part: { tool: "shell", state: {
  status: "completed", input: { command }, output, metadata: { metadata: { exit, status: "completed" } },
} } })

test("recognizes Codex PowerShell and Bash wrappers and reports repeated reads without paths", () => {
  const run = createRunDiagnostics("codex")
  for (let cycle = 0; cycle < 3; cycle++) {
    run.observe(codexCommand('"C:\\Tools\\pwsh.exe" -Command "Get-Content -LiteralPath \'private file.txt\'"', "secret content"), cycle * 2 + 1)
    run.observe(codexCommand("/usr/bin/bash -lc 'cat src/private.js'", "another secret"), cycle * 2 + 2)
  }
  const report = run.report()
  assert.deepEqual(report.findings, [{ kind: "repeated-file-reads", line: 6, files: 2, runs: 3 }])
  assert.equal(report.activity.fileReads, 6)
  assert.doesNotMatch(JSON.stringify(report), /private|secret/)
})

test("normalizes Node test durations and correlates OpenCode shell results with exit codes", () => {
  const run = createRunDiagnostics("opencode")
  for (let index = 1; index <= 3; index++) {
    run.observe(openCodeShell("node --test xyz.test.js", `✖ spec (${index}.4ms)\nℹ duration_ms ${index}.83\nAssertionError: 1 !== 2`, 1), index)
  }
  assert.deepEqual(run.report().findings, [{ kind: "repeated-test-failure", line: 3, runner: "node --test", runs: 3, exitCode: 1 }])
})

test("changes to work, output, or result stop a stale test-failure streak", () => {
  const run = createRunDiagnostics("codex")
  const command = "npm test"
  run.observe(codexCommand(command, "expected fixture-1", 1))
  run.observe(codexCommand(command, "expected fixture-1", 1))
  run.observe(codexCommand(command, "expected fixture-2", 1))
  run.observe(codexCommand(command, "expected fixture-2", 1))
  run.observe(codexCommand(command, "ok", 0))
  run.observe(codexCommand(command, "expected fixture-2", 1))
  run.observe(codexCommand(command, "expected fixture-2", 1))
  run.observe({ type: "item.completed", item: { type: "file_change", status: "completed", changes: [{ path: "test.js" }] } })
  run.observe(codexCommand(command, "expected fixture-2", 1))
  run.observe(codexCommand(command, "expected fixture-2", 1))
  assert.equal(run.report().activity.fileChanges, 1)
  assert.deepEqual(run.report().findings, [])
})

test("detects repeated commands with no exit code even when the agent completes its turn", () => {
  const run = createRunDiagnostics("codex")
  for (let index = 1; index <= 3; index++) run.observe(codexCommand("cat private.txt", "", null), index)
  run.observe({ type: "turn.completed", usage: { input_tokens: 30, output_tokens: 5, cached_input_tokens: 6 } }, 4)
  assert.deepEqual(run.report().findings, [{ kind: "repeated-launch-failure", line: 3, runs: 3 }])
  assert.equal(run.report().status, "completed")
  assert.deepEqual(run.report().usage, { input: 30, output: 5, cachedInput: 6 })
})

test("reports findings from stdin as JSON or HTML, with optional failing CI exit status", () => {
  const input = ["chatter", ...Array(3).fill(JSON.stringify(codexCommand("npm test --private-argument", "hidden <script> token", 1)))].join("\n")
  for (const format of ["json", "html"]) {
    const run = spawnSync(process.execPath, [cli, "--agent", "codex", "--format", format, "--fail-on-warning"], { input, encoding: "utf8" })
    assert.equal(run.status, 2, run.stderr)
    assert.match(run.stderr, /line 4/)
    assert.match(run.stdout, /npm test/)
    assert.doesNotMatch(run.stdout + run.stderr, /private-argument|<script>|hidden/)
    if (format === "json") assert.equal(JSON.parse(run.stdout).ignoredLines, 1)
    else assert.match(run.stdout, /Loop Watch run report/)
  }
})
