#!/usr/bin/env node
import { copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, stat } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"

const source = dirname(fileURLToPath(import.meta.url))
const files = ["package.json", "tui.js", "tui-evidence.js", "read-loop.js", "shell-read.js", "test-command.js", "install.js"]

async function install(project) {
  const root = await realpath(resolve(project))
  if (!(await stat(root)).isDirectory()) throw new Error(`Expected a project folder at ${root}`)
  const plugins = join(root, ".opencode", "plugins")
  const destination = join(plugins, "opencode-loop-watch")
  await mkdir(plugins, { recursive: true })

  const stage = await mkdtemp(join(root, ".opencode", "loop-watch-install-"))
  try {
    for (const name of files) await copyFile(join(source, name), join(stage, name))
    try {
      await rename(stage, destination)
    } catch (error) {
      const existing = await stat(destination).catch((cause) => {
        if (cause.code === "ENOENT") return undefined
        throw cause
      })
      if (!existing) throw error
      for (const name of files) {
        const candidate = await readFile(join(destination, name)).catch((cause) => {
          if (cause.code === "ENOENT" || cause.code === "ENOTDIR" || cause.code === "EISDIR") return undefined
          throw cause
        })
        if (!candidate?.equals(await readFile(join(stage, name)))) {
          throw new Error(`A different installation already exists at ${destination}. Move that folder aside before reinstalling.`)
        }
      }
    }
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
  return destination
}

try {
  const { values } = parseArgs({ options: { project: { type: "string" }, help: { type: "boolean", short: "h" } } })
  if (values.help) {
    console.log("Install Loop Watch in an OpenCode project.\nUsage: opencode-loop-watch [--project <folder>]")
  } else {
    const destination = await install(values.project ?? process.cwd())
    console.log(`Loop Watch installed in ${destination}\nReopen the OpenCode v2 terminal and check /plugins.`)
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
