import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const installer = fileURLToPath(new URL("../install.js", import.meta.url))

test("installs into a clean project, supports repeat installs, and preserves conflicting files", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "loop watch test-"))
  t.after(() => rm(project, { recursive: true, force: true }))
  const install = () => spawnSync(process.execPath, [installer, "--project", project], { encoding: "utf8" })

  const first = install()
  assert.equal(first.status, 0, first.stderr)
  const directory = join(project, ".opencode", "plugins", "opencode-loop-watch")
  assert.deepEqual((await readdir(directory)).sort(), [
    "install.js", "package.json", "read-loop.js", "shell-read.js", "test-command.js", "tui-evidence.js", "tui.js",
  ])

  const second = install()
  assert.equal(second.status, 0, second.stderr)
  const entrypoint = join(directory, "tui.js")
  await writeFile(entrypoint, "existing customization\n")
  const conflict = install()
  assert.equal(conflict.status, 1)
  assert.match(conflict.stderr, /A different installation already exists/)
  assert.equal(await readFile(entrypoint, "utf8"), "existing customization\n")
  assert.deepEqual(await readdir(join(project, ".opencode")), ["plugins"])
})
