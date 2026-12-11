import { execFile } from "node:child_process"
import { stat } from "node:fs/promises"
import { basename, delimiter, dirname, extname, join, resolve } from "node:path"
import { parseArgs, promisify } from "node:util"
import { normalizeRecoveryPlan } from "./run-recover.js"

export const openCodeRunHelp = `Run a task in OpenCode and check the result in the current directory.
Usage: loop-watch run [options] "task" -- <check command> [arguments...]
Example: loop-watch run "Fix the failing date parser test" -- npm test
Options:
  --model <provider/model>        Override the configured OpenCode model.
  --opencode <path>               Use a specific OpenCode executable.
  --timeout-ms <milliseconds>     Total budget for OpenCode and checks (default: 600000).
  --idle-timeout-ms <milliseconds>  Stop on inactivity. Use 0 to disable (default: 120000, 180000 before the first work event).
  --format <text|json>            Print the report as text or JSON. Check output goes to stderr.
Exit 0 on a passing check, 2 on a failing check, 1 if the check could not decide, or 130 on cancellation.`

const execFileAsync = promisify(execFile)

async function isFile(path) {
  return Boolean((await stat(path).catch(() => null))?.isFile())
}

async function windowsLauncher(command, name, entry) {
  if (process.platform !== "win32") return [command]
  const extension = extname(command).toLowerCase()
  const qualified = basename(command) !== command || /^[a-z]:/i.test(command)
  if (basename(command, extname(command)).toLowerCase() !== name ||
      !["", ".exe", ".cmd", ".ps1"].includes(extension)) return [command]
  const directories = qualified ? [dirname(resolve(command))] : (process.env.PATH ?? "").split(delimiter)
  for (const directory of directories.filter(Boolean)) {
    const executable = join(directory, `${name}.exe`)
    if ((!extension || extension === ".exe") && await isFile(executable)) return [executable]
    if (extension === ".exe") continue
    const shim = join(directory, `${name}${extension || ".cmd"}`)
    if (!await isFile(shim)) continue
    const file = basename(directory).toLowerCase() === ".bin"
      ? join(dirname(directory), ...entry.slice(1)) : join(directory, ...entry)
    if (await isFile(file)) return name === "npm" ? [process.execPath, file] : [file]
    throw new Error(`Could not resolve the executable for ${shim}. Use the underlying executable or Node entry point.`)
  }
  return [command]
}

function duration(value, fallback, name, minimum) {
  if (value === undefined) return fallback
  const number = Number(value)
  if (!/^\d+$/.test(value) || !Number.isInteger(number) || number < minimum || number > 2_147_483_647) {
    throw new Error(`${name} needs an integer between ${minimum} and 2147483647 milliseconds.`)
  }
  return number
}

export async function prepareOpenCodeRun(args, cwd = process.cwd()) {
  const separator = args.indexOf("--")
  const { values, positionals } = parseArgs({
    args: separator < 0 ? args : args.slice(0, separator), allowPositionals: true,
    options: {
      model: { type: "string" }, opencode: { type: "string", default: "opencode" },
      "timeout-ms": { type: "string" }, "idle-timeout-ms": { type: "string" },
      format: { type: "string", default: "text" }, help: { type: "boolean", short: "h" },
    },
  })
  if (values.help) return null
  if (positionals.length !== 1 || !positionals[0].trim() || !values.opencode.trim() ||
      (values.model !== undefined && !values.model.trim()) || !["text", "json"].includes(values.format) ||
      separator < 0 || !args[separator + 1]?.trim()) throw new Error(openCodeRunHelp)

  const timeoutMs = duration(values["timeout-ms"], 600_000, "--timeout-ms", 1)
  const idleTimeoutMs = duration(values["idle-timeout-ms"], 120_000, "--idle-timeout-ms", 0)
  const openCode = await windowsLauncher(values.opencode, "opencode", ["node_modules", "opencode-ai", "bin", "opencode.exe"])
  const [checker, ...checkArgs] = args.slice(separator + 1)
  const checkCommand = await windowsLauncher(checker, "npm", ["node_modules", "npm", "bin", "npm-cli.js"])
  let help
  try {
    const { stdout, stderr } = await execFileAsync(openCode[0], [...openCode.slice(1), "run", "--help"], {
      cwd, timeout: 5_000, maxBuffer: 128 * 1024, windowsHide: true,
    })
    help = `${stdout}\n${stderr}`
  } catch (error) {
    const reason = error.code === "ENOENT" ? "Check your PATH or pass --opencode <path>." : "Check that opencode run --help works."
    throw new Error(`Could not start OpenCode. ${reason}`)
  }
  const run = [...openCode, "run", "--format", "json"]
  if (/(?:^|\s)--standalone\s/m.test(help)) run.push("--standalone")
  if (values.model) run.push("--model", values.model)
  const plan = normalizeRecoveryPlan({
    version: 1, agent: "opencode", prompt: positionals[0], argv: [...run, "--", "{{prompt}}"],
    resumeArgv: [...run, "--session", "{{session}}", "--", "{{prompt}}"],
    verify: [checker, ...checkArgs], timeoutMs, verifyReserveMs: Math.min(60_000, Math.floor(timeoutMs / 4)),
    idleTimeoutMs: idleTimeoutMs || undefined,
    idleStartupTimeoutMs: idleTimeoutMs ? (values["idle-timeout-ms"] === undefined ? 180_000 : idleTimeoutMs) : undefined,
    retryOnVerificationFailure: true,
  }, cwd)
  return { plan, format: values.format, directVerify: [...checkCommand, ...checkArgs] }
}
