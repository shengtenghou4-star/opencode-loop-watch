import { readFile, realpath, stat } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { agents } from "./run-input.js"

const pair = ["baseline", "candidate"]

function text(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} must be a non-empty string.`)
  return value
}

function command(value, label) {
  if (!Array.isArray(value) || !value.length || value.some((argument) => typeof argument !== "string" || argument.includes("\0"))) {
    throw new Error(`${label} must be an argv array of strings.`)
  }
  text(value[0], `${label} executable`)
  return value
}

function positive(value, label, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(`${label} must be an integer from 1 to ${max}.`)
  return value
}

export async function readBenchConfig(path) {
  const file = await realpath(resolve(path))
  const directory = dirname(file)
  let raw
  try {
    raw = JSON.parse((await readFile(file, "utf8")).trim())
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`Invalid benchmark JSON in ${path}.`, { cause: error })
    throw error
  }
  if (raw?.version !== 1) throw new Error("Benchmark version must be 1.")
  if (!Array.isArray(raw.tasks) || !raw.tasks.length) throw new Error("The benchmark needs at least one task.")

  const ids = new Set()
  const tasks = await Promise.all(raw.tasks.map(async (task, index) => {
    const field = `tasks[${index}]`
    const id = text(task?.id, `${field}.id`)
    if (ids.has(id)) throw new Error(`Duplicate task ID ${id}.`)
    ids.add(id)
    const fixture = await realpath(resolve(directory, text(task.fixture, `${field}.fixture`)))
    if (!(await stat(fixture)).isDirectory()) throw new Error(`${field}.fixture must be a directory.`)
    return { id, fixture, prompt: text(task.prompt, `${field}.prompt`), verify: command(task.verify, `${field}.verify`) }
  }))
  const variants = Object.fromEntries(pair.map((key) => {
    const variant = raw.variants?.[key]
    const field = `variants.${key}`
    if (!agents.includes(variant?.agent)) throw new Error(`${field}.agent must be one of ${agents.join(", ")}.`)
    const env = variant.env ?? {}
    if (typeof env !== "object" || Array.isArray(env) || Object.entries(env).some(
      ([name, value]) => !name || /[=\0]/.test(name) || typeof value !== "string" || value.includes("\0"),
    )) throw new Error(`${field}.env must map environment names to strings.`)
    return [key, { label: text(variant.label, `${field}.label`), agent: variant.agent, argv: command(variant.argv, `${field}.argv`), env }]
  }))

  return {
    directory, tasks, variants, name: text(raw.name, "name"), note: raw.note == null ? null : text(raw.note, "note"),
    repeat: positive(raw.repeat ?? 1, "repeat"),
    timeoutMs: positive(raw.timeoutMs ?? 600_000, "timeoutMs", 2_147_483_647),
    verifyTimeoutMs: positive(raw.verifyTimeoutMs ?? 60_000, "verifyTimeoutMs", 2_147_483_647),
  }
}

export function expandArguments(argv, placeholders) {
  return argv.map((argument) => argument.replace(/\{\{(suite|workspace|prompt|session)\}\}/g, (match, key) => placeholders[key] ?? match))
}
