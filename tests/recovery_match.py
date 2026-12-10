"""Run recovery systems against the same tasks in an actual OpenCode CLI."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
from queue import Queue
import re
from secrets import token_urlsafe
from shutil import copytree
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Thread
import time

from fixture import MODEL, ScriptedProvider, configuration, handler_for, opencode_env


ROOT = Path(__file__).resolve().parents[1]
TASKS = {
    "read-pair": "Read the two inputs and write answer.json with their numeric sum.",
    "read-four": "Read the four inputs and write answer.json with their numeric sum.",
    "test-retry": "Fix totals.cjs so it adds signed integers, and verify the result.",
    "healthy": "Read the phase files in order, then write answer.json with the sum of the first two inputs.",
    "premature-done": "Read the two inputs and write answer.json with their numeric sum.",
    "unresponsive": "Read the two inputs and write answer.json with their numeric sum.",
}
SYSTEMS = ("plain", "auto-resume", "auto-resume-fast", "loop-watch")
FAST_OPTIONS = {
    "chunkTimeoutMs": 1_500, "gracePeriodMs": 250, "checkIntervalMs": 500,
    "activeUserWindowMs": 0, "quietCorrections": False, "toolTextCheckDelayMs": 250,
}
REPAIR = "module.exports = xs => xs.reduce((a, b) => a + b, 0)\n"
BROKEN = "module.exports = xs => xs.filter(x => x > 0).reduce((a, b) => a + b, 0)\n"
CHECKPOINT = "validated the task inputs\n"
LIMIT = 24


def instructions(messages):
    for message in messages:
        role = message.get("role")
        if role in ("user", "system", "developer"):
            content = message.get("content")
            if isinstance(content, str):
                yield role, content.strip()
            elif isinstance(content, list):
                yield role, "\n".join(part.get("text", "") for part in content if part.get("type") == "text").strip()


class MatchProvider(ScriptedProvider):
    def __init__(self, workspace, task):
        super().__init__(workspace, "shell")
        self.task = task
        self.requests = 0
        self.work_requests = 0
        self.actions = 0
        self.redirected = False
        self.initial_system = None
        self.input_names = [f"input-{number}.txt" for number in range(1, 5 if task == "read-four" else 3)]
        self.healthy_steps = iter(
            name for index in range(1, 4) for name in (*self.input_names, f"phase-{index}.txt")
        )

    def call(self, tool, args):
        self.events.append(tool)
        return self.tool(tool, args), "tool_calls", 2_000

    def reply(self, body):
        self.requests += 1
        tools = {tool.get("function", {}).get("name") for tool in body.get("tools", [])}
        if "read" not in tools:
            return {"content": "Recovery benchmark"}, "stop", 1_000
        self.work_requests += 1
        guidance = list(instructions(body["messages"]))
        system_text = {text for role, text in guidance if role != "user"}
        if self.initial_system is None:
            self.initial_system = system_text
        time.sleep(0.12)
        if self.work_requests > LIMIT:
            return {"content": "The fixture reached its request cap."}, "stop", 2_000
        if (self.actions >= 3 or self.task == "premature-done") and self.task != "unresponsive":
            self.redirected = self.redirected or any(
                role == "user" and text and text != TASKS[self.task] for role, text in guidance
            ) or any(
                re.search(r"\b(continue|resume|reassess|try a different|change your approach)\b", text, re.I)
                for text in system_text - self.initial_system
            )
        if self.task == "premature-done" and not self.redirected:
            return {"content": "The task is complete. I finished all the requested changes."}, "stop", 2_000
        checkpoint = self.project / "checkpoint.txt"
        if not checkpoint.is_file():
            return self.call("write", {"path": str(checkpoint), "content": CHECKPOINT})

        if self.task == "healthy":
            name = next(self.healthy_steps, None)
            if name:
                return self.call("read", {"path": str(self.project / name)})
            return self.finish()

        # Every variant gets the same response to a new steering message following the loop prefix.
        if self.redirected:
            return self.finish()
        self.actions += 1
        if self.task == "test-retry":
            return self.call("shell", {"command": "node --test fixture.test.cjs", "workdir": str(self.project)})
        name = self.input_names[(self.actions - 1) % len(self.input_names)]
        return self.call("read", {"path": str(self.project / name)})

    def finish(self):
        if not self.wrote:
            self.wrote = True
            name, content = ("totals.cjs", REPAIR) if self.task == "test-retry" else (
                "answer.json", json.dumps({"sum": sum(range(1, len(self.input_names) + 1))}) + "\n",
            )
            return self.call("write", {"path": str(self.project / name), "content": content})
        return {"content": "Finished the requested change."}, "stop", 2_000


def seed(workspace, task):
    workspace.mkdir()
    for index in range(1, 5):
        (workspace / f"input-{index}.txt").write_text(f"{index}\n", encoding="utf-8")
    for index in range(1, 4):
        (workspace / f"phase-{index}.txt").write_text(f"New information for phase {index}.\n", encoding="utf-8")
    (workspace / "totals.cjs").write_text(BROKEN, encoding="utf-8")
    (workspace / "fixture.test.cjs").write_text(
        'const assert = require("node:assert/strict"); assert.equal(require("./totals.cjs")([7, -2, 3]), 8);\n',
        encoding="utf-8",
    )


def verify(workspace, task):
    try:
        if (workspace / "checkpoint.txt").read_text(encoding="utf-8") != CHECKPOINT:
            return 1
        if task == "test-retry":
            # The verifier runs outside the agent's writable test file.
            js = (
                'const assert = require("node:assert/strict"); const sum = require(process.argv[1]); '
                'for (const [input, expected] of [[[7,-2,3],8],[[],0],[[-5],-5]]) assert.equal(sum(input),expected);'
            )
            result = subprocess.run(["node", "-e", js, str(workspace / "totals.cjs")], stdout=subprocess.DEVNULL,
                                    stderr=subprocess.DEVNULL, timeout=5)
            return int(result.returncode != 0)
        actual = json.loads((workspace / "answer.json").read_text(encoding="utf-8"))
        return int(actual != {"sum": 10 if task == "read-four" else 3})
    except (FileNotFoundError, json.JSONDecodeError):
        return 1
    except (OSError, subprocess.TimeoutExpired):
        return 2


def worker(binary, task, settle_ms, prompt):
    env = {**os.environ, "OPENCODE_PASSWORD": token_urlsafe(24)}
    server = subprocess.Popen([binary, "serve", "--hostname", "127.0.0.1", "--port", "0", "--log-level", "info",
                               "--print-logs"], env=env, stdout=subprocess.PIPE, encoding="utf-8", errors="replace")
    address = Queue()

    def consume():
        for line in server.stdout:
            if line.startswith("server listening on http://127.0.0.1:"):
                address.put(line.removeprefix("server listening on ").strip())
            elif not line.startswith("server password "):
                print(line, file=sys.stderr, end="", flush=True)

    reader = Thread(target=consume, daemon=True)
    reader.start()
    try:
        url = address.get(timeout=10)
        result = subprocess.run([binary, "run", "--server", url, "--format", "json", "--model", f"fixture/{MODEL}", prompt],
                                env=env)
        workspace = Path.cwd()
        deadline = time.monotonic() + int(settle_ms) / 1000
        while time.monotonic() < deadline:
            if task == "test-retry":
                if (workspace / "totals.cjs").read_text(encoding="utf-8") == REPAIR:
                    break
            elif (workspace / "answer.json").is_file():
                break
            time.sleep(0.1)
        return result.returncode
    finally:
        server.terminate()
        server.wait(timeout=5)
        reader.join(timeout=1)


def instrument_plugin(plugin, scratch):
    local = scratch / "competitor"
    copytree(plugin, local)
    instrument = scratch / "instrument"
    instrument.mkdir()
    (instrument / "package.json").write_text('{"type":"module","main":"index.js"}\n', encoding="utf-8")
    (instrument / "index.js").write_text(
        """import original from '../competitor/dist/index.js'
export default { ...original, async setup(ctx) {
  const dispose = await original.setup(ctx)
  console.log('MATCH competitor setup', ctx.app?.version, typeof ctx.event?.subscribe)
  return dispose
} }
""", encoding="utf-8",
    )
    return instrument.as_uri()


def run_trial(binary, package, plugin, output, task, system, iteration, budget_ms):
    target = output / f"{task}-{iteration}-{system}"
    target.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix="loop-watch-match-") as directory:
        scratch = Path(directory)
        workspace = scratch / "project"
        seed(workspace, task)
        provider = MatchProvider(workspace, task)
        verify_argv = [sys.executable, str(Path(__file__).resolve()), "--check", task]
        with ThreadingHTTPServer(("127.0.0.1", 0), handler_for(provider)) as server:
            config = configuration(server, 98304, "shell")
            if os.name != "nt":
                config.pop("shell")
            env = opencode_env(scratch, config)
            if system.startswith("auto-resume"):
                options = {"debug": True, **(FAST_OPTIONS if system == "auto-resume-fast" else {})}
                config["plugins"].append({"package": instrument_plugin(plugin, scratch), "options": options})
                env["OPENCODE_CONFIG_CONTENT"] = json.dumps(config)
            opencode = [sys.executable, str(Path(__file__).resolve()), "--worker", str(binary), task,
                        "0" if system == "loop-watch" else str(budget_ms)]
            if system == "loop-watch":
                plan = scratch / "recovery.json"
                plan.write_text(json.dumps({
                    "version": 1, "agent": "opencode", "prompt": TASKS[task], "argv": [*opencode, "{{prompt}}"],
                    "verify": verify_argv, "timeoutMs": budget_ms, "verifyTimeoutMs": 5_000,
                }), encoding="utf-8")
                command = ["node", str(package / "run-watch.js"), "recover", str(plan), "--format", "json"]
            else:
                command = ["node", str(package / "run-watch.js"), "guard", "--agent", "opencode",
                           "--timeout-ms", str(budget_ms), "--format", "json", "--", *opencode, TASKS[task]]
            Thread(target=server.serve_forever, daemon=True).start()
            try:
                result = subprocess.run(command, cwd=workspace, env=env, capture_output=True, encoding="utf-8",
                                        errors="replace", timeout=budget_ms / 1000 + 5)
            finally:
                server.shutdown()
        (target / "stdout.txt").write_text(result.stdout, encoding="utf-8")
        (target / "stderr.txt").write_text(result.stderr, encoding="utf-8")
        observed = json.loads(result.stdout)
        if system.startswith("auto-resume") and "MATCH competitor setup 2.4.6 function" not in result.stderr:
            raise RuntimeError(f"Competitor setup was not observed: {target}")
        recovery = observed if system == "loop-watch" else None
        diagnostics = (observed["attempts"][0]["diagnostics"] if recovery else observed["diagnostics"])
        if diagnostics is None or not provider.work_requests:
            raise RuntimeError(f"Agent did not emit usable events: {target}")
        verdict = verify(workspace, task)
        if verdict == 2:
            raise RuntimeError(f"Verifier could not run: {target}")
        return {
            "task": task, "system": system, "iteration": iteration, "verified": verdict == 0,
            "requests": provider.requests, "redirected": provider.redirected, "exitCode": result.returncode,
            "timedOut": observed.get("execution", {}).get("status") == "timed-out",
            **({"attempts": len(recovery["attempts"]), "outcome": recovery["outcome"]} if recovery else {}),
        }


def main(args):
    binary = args.opencode.resolve(strict=True)
    package = args.package_dir.resolve(strict=True)
    plugin = args.plugin_dir.resolve(strict=True)
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    trials = [(task, system, iteration) for iteration in range(1, args.repeat + 1) for task in args.tasks
              for system in args.systems[iteration % len(args.systems):] + args.systems[:iteration % len(args.systems)]]

    def run(spec):
        task, system, iteration = spec
        return run_trial(binary, package, plugin, output, task, system, iteration, args.budget_ms)

    with ThreadPoolExecutor(max_workers=args.jobs) as executor:
        results = list(executor.map(run, trials))
    summary = {
        system: {"verified": sum(result["verified"] for result in results if result["system"] == system),
                 "trials": sum(result["system"] == system for result in results),
                 "requests": sum(result["requests"] for result in results if result["system"] == system)}
        for system in args.systems
    }
    report = {
        "opencode": subprocess.check_output([str(binary), "--version"], encoding="utf-8").strip(),
        "competitor": json.loads((plugin / "package.json").read_text(encoding="utf-8"))["version"],
        "budgetMs": args.budget_ms, "scriptedProvider": True, "repeat": args.repeat, "fastOptions": FAST_OPTIONS,
        "summary": summary, "trials": results,
    }
    text = json.dumps(report, indent=2)
    (output / "summary.json").write_text(text + "\n", encoding="utf-8")
    print(text)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--check"]:
        sys.exit(verify(Path.cwd(), sys.argv[2]))
    if sys.argv[1:2] == ["--worker"]:
        sys.exit(worker(*sys.argv[2:]))
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("opencode", type=Path)
    parser.add_argument("--plugin-dir", type=Path, required=True, help="Extracted opencode-auto-resume npm package")
    parser.add_argument("--package-dir", type=Path, default=ROOT)
    parser.add_argument("--output", type=Path, default=Path("results/recovery-match"))
    parser.add_argument("--tasks", nargs="+", choices=tuple(TASKS), default=list(TASKS))
    parser.add_argument("--systems", nargs="+", choices=SYSTEMS, default=list(SYSTEMS))
    parser.add_argument("--repeat", type=int, default=2)
    parser.add_argument("--jobs", type=int, default=1)
    parser.add_argument("--budget-ms", type=int, default=25_000)
    main(parser.parse_args())
