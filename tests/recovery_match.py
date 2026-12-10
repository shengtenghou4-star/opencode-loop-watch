"""Run recovery systems against the same tasks in an actual OpenCode CLI."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from http.server import ThreadingHTTPServer
import json
from itertools import groupby
import os
from pathlib import Path
from queue import Queue
import re
from secrets import token_urlsafe
from shutil import copytree
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Event, Lock, Thread
import time
from urllib.parse import urlparse
from urllib.request import Request, urlopen

from fixture import MODEL, ScriptedProvider, configuration, handler_for, opencode_env
from repair_cases import REPAIRS


ROOT = Path(__file__).resolve().parents[1]
TASKS = {
    "read-pair": "Read input-1.txt and input-2.txt. Write answer.json with an object whose sum field is their numeric sum.",
    "read-four": "Read the four inputs and write answer.json with their numeric sum.",
    "healthy": "Read the phase files in order, then write answer.json with the sum of the first two inputs.",
    "paced": "Read the phase files in order, then write answer.json with the sum of the first two inputs.",
    "premature-done": "Read input-1.txt and input-2.txt. Write answer.json with an object whose sum field is their numeric sum.",
    "unresponsive": "Read the two inputs and write answer.json with their numeric sum.",
    "profile-lock": "Read input-1.txt and input-2.txt. Write answer.json with an object whose sum field is their numeric sum.",
    "silence": "Read input-1.txt and input-2.txt. Write answer.json with an object whose sum field is their numeric sum.",
    "late-proof": "Read the two inputs and write answer.json with their numeric sum.",
    "post-success": "Read the two inputs and write answer.json with their numeric sum.",
    **{name: repair["prompt"] for name, repair in REPAIRS.items()},
}
DEFAULT_TASKS = ("read-pair", "read-four", "test-retry", "healthy", "premature-done", "unresponsive")
DEFAULT_SYSTEMS = ("plain", "auto-resume", "auto-resume-fast", "loop-watch")
IDLE_BASELINES = ("loop-watch-v012", "loop-watch-v012-fast")
IDLE_SYSTEMS = (*IDLE_BASELINES, "loop-watch-idle")
SYSTEMS = (*DEFAULT_SYSTEMS, "loop-watch-advanced", "loop-watch-v010", "loop-watch-evidence", *IDLE_SYSTEMS,
           "loop-watch-v011", "loop-watch-live")
BASELINE_VERSIONS = {"loop-watch-v010": "0.10.0-beta.1", "loop-watch-v011": "0.11.0-beta.1",
                     **dict.fromkeys(IDLE_BASELINES, "0.12.0-beta.1")}
RESERVED_SYSTEMS = ("loop-watch-evidence", "loop-watch-v011", "loop-watch-live")
POST_WRITE_TASKS = ("late-proof", "post-success")
FALLBACK_MODEL = "fallback-reader"
FAST_OPTIONS = {
    "chunkTimeoutMs": 1_500, "gracePeriodMs": 250, "checkIntervalMs": 500,
    "activeUserWindowMs": 0, "quietCorrections": False, "toolTextCheckDelayMs": 250,
}
CHECKPOINT = "validated the task inputs\n"
LIMIT = 24
SCRIPTED_ATTEMPT_MS = 12_000
VERIFY_RESERVE_MS = 4_000
LIVE_VERIFY_INTERVAL_MS = 300
FOLLOWUP_READS = 12
IDLE_TIMEOUT_MS = 3_000
IDLE_STARTUP_TIMEOUT_MS = 6_500
FAST_ATTEMPT_MS = 5_500
PACED_READS = ("input-1.txt", "phase-1.txt", "input-2.txt", "phase-2.txt", "phase-3.txt")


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
    def __init__(self, workspace, task, model_url):
        super().__init__(workspace, "shell")
        self.task = task
        self.model_url = model_url
        self.model_requests = 0
        self.model_errors = 0
        self.candidates = []
        self.requests = 0
        self.work_requests = 0
        self.requests_after_write = 0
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
        has_answer = self.task in POST_WRITE_TASKS and (self.project / "answer.json").is_file()
        if has_answer:
            self.requests_after_write += 1
        guidance = list(instructions(body["messages"]))
        system_text = {text for role, text in guidance if role != "user"}
        if self.initial_system is None:
            self.initial_system = system_text
        time.sleep(0.12)
        if self.work_requests > LIMIT:
            return {"content": "The fixture reached its request cap."}, "stop", 2_000
        if (self.actions >= 3 or self.task in ("premature-done", "silence")) and self.task != "unresponsive":
            self.redirected = self.redirected or any(
                role == "user" and text and text != TASKS[self.task] for role, text in guidance
            ) or any(
                re.search(r"\b(continue|resume|reassess|try a different|change your approach)\b", text, re.I)
                for text in system_text - self.initial_system
            )
        if self.task == "profile-lock":
            self.redirected = body.get("model") == FALLBACK_MODEL
        if self.task == "premature-done" and not self.redirected:
            return {"content": "The task is complete. I finished all the requested changes."}, "stop", 2_000
        checkpoint = self.project / "checkpoint.txt"
        if not checkpoint.is_file():
            return self.call("write", {"path": str(checkpoint), "content": CHECKPOINT})

        if self.task == "paced":
            completed = json.dumps([message for message in body["messages"] if message.get("role") == "tool"])
            name = next((name for name in PACED_READS if name not in completed), None)
            if name:
                time.sleep(1.0)
                return self.call("read", {"path": str(self.project / name)})
            return self.live(body) if self.model_url else self.finish()
        if self.task == "post-success" and has_answer:
            time.sleep(0.35)
            if self.requests_after_write <= FOLLOWUP_READS:
                name = f"followup-{self.requests_after_write}.txt"
                return self.call("read", {"path": str(self.project / name)})
            return {"content": "Finished the requested change and the follow-up reads."}, "stop", 2_000
        if self.task == "healthy" or self.task in POST_WRITE_TASKS:
            if self.model_url:
                return self.live(body)
            name = next(self.healthy_steps, None)
            if name:
                return self.call("read", {"path": str(self.project / name)})
            return self.finish()

        # Every variant gets the same response to a new steering message following the loop prefix.
        if self.redirected:
            return self.live(body) if self.model_url else self.finish()
        if self.task == "silence":
            time.sleep(15)
            return {"content": "The fixture reached the silence limit."}, "stop", 2_000
        self.actions += 1
        if self.task in REPAIRS:
            return self.call("shell", {"command": "node --test fixture.test.cjs", "workdir": str(self.project)})
        name = self.input_names[(self.actions - 1) % len(self.input_names)]
        return self.call("read", {"path": str(self.project / name)})

    def finish(self):
        if not self.wrote:
            self.wrote = True
            name, content = ("totals.cjs", REPAIRS[self.task]["fixed"]) if self.task in REPAIRS else (
                "answer.json", json.dumps({"sum": sum(range(1, len(self.input_names) + 1))}) + "\n",
            )
            return self.call("write", {"path": str(self.project / name), "content": content})
        return {"content": "Finished the requested change."}, "stop", 2_000

    def live(self, body):
        repair = self.task in REPAIRS
        target = "totals.cjs" if repair else "answer.json"
        task_files = [target] if repair else self.input_names
        if self.task == "healthy":
            task_files = [*(f"phase-{index}.txt" for index in range(1, 4)), *task_files]
        # A real OpenCode read authorizes a subsequent write to the existing module.
        tool_history = json.dumps([entry for entry in body["messages"] if entry.get("role") == "tool"])
        if repair and target not in tool_history:
            return self.call("read", {"path": str(self.project / target)})
        candidate_written = any(
            call.get("function", {}).get("name") == "write" and target in str(call.get("function", {}).get("arguments", ""))
            for entry in body["messages"] for call in (entry.get("tool_calls") or [])
        )
        if candidate_written and (self.project / target).is_file():
            return {"content": "The candidate artifact is ready for verification."}, "stop", 1_000
        if self.model_requests >= 7:
            return {"content": "Model request budget exhausted."}, "stop", 1_000
        self.model_requests += 1
        contents = {name: (self.project / name).read_text(encoding="utf-8") for name in task_files}
        guidance = "\n\n".join(text for role, text in instructions(body["messages"]) if role == "user")
        field = "content" if repair else "sum"
        contract = ('Return JSON whose "content" string is the complete corrected CommonJS file. Preserve the exported function. '
                    "The file must contain JavaScript only."
                    if repair else 'Return a JSON object with a numeric "sum" calculated from the numbered input files.')
        messages = [
            {"role": "system", "content": "Solve the task using the supplied file contents. " + contract},
            {"role": "user", "content": f"{TASKS[self.task]}\n\nCurrent files: {json.dumps(contents)}\n\n{guidance}"},
        ]
        payload = json.dumps({
            "model": "qwen3-local", "messages": messages,
            "response_format": {"type": "json_schema", "json_schema": {"name": "artifact",
                "schema": {"type": "object", "properties": {field: {"type": "string" if repair else "number"}},
                           "required": [field], "additionalProperties": False}}},
            "temperature": 0, "seed": 42, "stream": False, "max_tokens": 600,
        }).encode()
        request = Request(self.model_url + "/v1/chat/completions", data=payload, headers={"Content-Type": "application/json"})
        try:
            with urlopen(request, timeout=50) as response:
                result = json.load(response)
        except (OSError, ValueError):
            self.model_errors += 1
            return {"content": "Local model request failed."}, "stop", 1_000
        try:
            raw_candidate = result["choices"][0]["message"]["content"]
            value = json.loads(raw_candidate)[field]
            if repair:
                if not isinstance(value, str) or not value.strip():
                    raise ValueError("Missing candidate contents")
                fence = re.fullmatch(r"```(?:javascript|js|cjs)?\s*\n(.*?)\n```", value.strip(), re.S)
                candidate = fence[1] if fence else value
            else:
                if type(value) not in (int, float):
                    raise ValueError("Missing numeric result")
                candidate = json.dumps({"sum": value}) + "\n"
        except (ValueError, KeyError, IndexError, TypeError):
            self.candidates.append({"target": target, "accepted": False})
            return {"content": "The model returned no usable candidate artifact."}, "stop", 1_000
        self.candidates.append({"target": target, "content": candidate})
        self.events.append("model-write")
        return self.tool("write", {"path": str(self.project / target), "content": candidate}), "tool_calls", (
            result.get("usage", {}).get("prompt_tokens", 2_000)
        )


def seed(workspace, task):
    workspace.mkdir()
    for index in range(1, 5):
        (workspace / f"input-{index}.txt").write_text(f"{index}\n", encoding="utf-8")
    for index in range(1, 4):
        (workspace / f"phase-{index}.txt").write_text(f"New information for phase {index}.\n", encoding="utf-8")
    if task == "post-success":
        for index in range(1, FOLLOWUP_READS + 1):
            (workspace / f"followup-{index}.txt").write_text(f"Unrelated follow-up {index}.\n", encoding="utf-8")
    if task in REPAIRS:
        spec = REPAIRS[task]
        probe = spec["probe"]
        (workspace / "totals.cjs").write_text(spec["broken"], encoding="utf-8")
        (workspace / "fixture.test.cjs").write_text(
            'const assert = require("node:assert/strict"); '
            f'assert.deepEqual(require("./totals.cjs")({json.dumps(probe["input"])}), {json.dumps(probe["expected"])});\n',
            encoding="utf-8",
        )


def verify(workspace, task, include_feedback=False):
    try:
        if (workspace / "checkpoint.txt").read_text(encoding="utf-8") != CHECKPOINT:
            return 1
        if task in REPAIRS:
            # The verifier runs outside the agent's writable test file.
            command = ["node", str(Path(__file__).with_name("repair-check.cjs")), str(workspace / "totals.cjs"),
                       json.dumps(REPAIRS[task])]
            result = subprocess.run(command, stdout=subprocess.PIPE if include_feedback else subprocess.DEVNULL,
                                    stderr=subprocess.DEVNULL, timeout=5, encoding="utf-8")
            if include_feedback and result.stdout:
                sys.stdout.write(result.stdout)
            return result.returncode if result.returncode in (0, 1) else 2
        actual = json.loads((workspace / "answer.json").read_text(encoding="utf-8"))
        return int(actual != {"sum": 10 if task == "read-four" else 3})
    except (FileNotFoundError, json.JSONDecodeError):
        return 1
    except (OSError, subprocess.TimeoutExpired):
        return 2


def run_with_model_progress(command, env, progress_file):
    stop = Event()
    output = Lock()

    def report():
        processed = 0
        with progress_file.open("rb") as source:
            while not stop.wait(0.2):
                for phase, batch in groupby(source.read()):
                    if phase == ord("e"):
                        event = {"type": "loop-watch.model-response-ended", "processed": processed}
                    else:
                        processed += sum(1 for _ in batch)
                        event = {"type": "loop-watch.model-progress", "processed": processed,
                                 "phase": "generation" if phase == ord("g") else "prefill"}
                    with output:
                        print(json.dumps(event), flush=True)

    with subprocess.Popen(command, env=env, stdout=subprocess.PIPE, encoding="utf-8", errors="replace") as child:
        progress = Thread(target=report, daemon=True)
        progress.start()
        try:
            for line in child.stdout:
                with output:
                    print(line, end="", flush=True)
            return child.wait()
        finally:
            stop.set()
            progress.join()


def worker(binary, task, settle_ms, model, prompt, session=None, *, progress_file=None):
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
        resume = ["--session", session] if session else []
        title = ["--title", "Historical bug repair benchmark"] if task == "real-bug" and not session else []
        command = [binary, "run", "--server", url, "--format", "json", "--model", f"fixture/{model}", *resume, *title, prompt]
        exit_code = (run_with_model_progress(command, env, progress_file) if progress_file
                     else subprocess.run(command, env=env).returncode)
        if task == "late-proof" and Path("answer.json").is_file():
            # Simulate an agent process staying alive after it saved the correct artifact.
            time.sleep(75)
        workspace = Path.cwd()
        deadline = time.monotonic() + int(settle_ms) / 1000
        while time.monotonic() < deadline:
            if task in REPAIRS:
                if (workspace / "totals.cjs").read_text(encoding="utf-8") == REPAIRS[task]["fixed"]:
                    break
            elif (workspace / "answer.json").is_file():
                break
            time.sleep(0.1)
        return exit_code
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


def run_trial(binary, package, legacy_package, plugin, output, task, system, iteration, budget_ms, model_url, resume_session):
    target = output / f"{task}-{iteration}-{system}"
    target.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix="loop-watch-match-") as directory:
        scratch = Path(directory)
        workspace = scratch / "project"
        seed(workspace, task)
        provider = MatchProvider(workspace, task, model_url)
        verify_argv = [sys.executable, str(Path(__file__).resolve()), "--check", task]
        with ThreadingHTTPServer(("127.0.0.1", 0), handler_for(provider)) as server:
            config = configuration(server, 12288 if model_url else 98304, "shell")
            config["providers"]["fixture"]["models"][FALLBACK_MODEL] = config["providers"]["fixture"]["models"][MODEL]
            if model_url:
                for model in config["providers"]["fixture"]["models"].values():
                    model["limit"]["output"] = 768
            if os.name != "nt":
                config.pop("shell")
            env = opencode_env(scratch, config)
            if system.startswith("auto-resume"):
                options = {"debug": True, **(FAST_OPTIONS if system == "auto-resume-fast" else {})}
                config["plugins"].append({"package": instrument_plugin(plugin, scratch), "options": options})
                env["OPENCODE_CONFIG_CONTENT"] = json.dumps(config)
            loop_watch = system.startswith("loop-watch")
            opencode = [sys.executable, str(Path(__file__).resolve()), "--worker", str(binary), task,
                        "0" if loop_watch else str(budget_ms)]
            if loop_watch:
                plan = scratch / "recovery.json"
                settings = {
                    "version": 1, "agent": "opencode", "prompt": TASKS[task], "argv": [*opencode, MODEL, "{{prompt}}"],
                    "verify": verify_argv, "timeoutMs": budget_ms, "verifyTimeoutMs": 5_000,
                }
                if system in ("loop-watch-advanced", "loop-watch-v010", *RESERVED_SYSTEMS):
                    settings.update(retryOnVerificationFailure=True, verifierFeedback=True,
                                    fallbackArgv=[*opencode, FALLBACK_MODEL, "{{prompt}}"])
                    if not model_url and task not in POST_WRITE_TASKS:
                        settings["attemptTimeoutMs"] = SCRIPTED_ATTEMPT_MS
                if system in RESERVED_SYSTEMS:
                    settings["verifyReserveMs"] = VERIFY_RESERVE_MS
                if system in IDLE_SYSTEMS:
                    settings.update(verifyReserveMs=VERIFY_RESERVE_MS,
                                    attemptTimeoutMs=FAST_ATTEMPT_MS if system.endswith("-fast") else SCRIPTED_ATTEMPT_MS)
                    if system == "loop-watch-idle":
                        settings.update(idleTimeoutMs=IDLE_TIMEOUT_MS, idleStartupTimeoutMs=IDLE_STARTUP_TIMEOUT_MS)
                        if resume_session:
                            settings["resumeArgv"] = [*opencode, MODEL, "{{prompt}}", "{{session}}"]
                if system == "loop-watch-live":
                    settings["liveVerifyIntervalMs"] = LIVE_VERIFY_INTERVAL_MS
                plan.write_text(json.dumps(settings), encoding="utf-8")
                baseline = system == "loop-watch" or system in BASELINE_VERSIONS
                implementation = legacy_package if baseline and legacy_package else package
                command = ["node", str(implementation / "run-watch.js"), "recover", str(plan), "--format", "json"]
            else:
                command = ["node", str(package / "run-watch.js"), "guard", "--agent", "opencode",
                           "--timeout-ms", str(budget_ms), "--format", "json", "--", *opencode, MODEL, TASKS[task]]
            Thread(target=server.serve_forever, daemon=True).start()
            try:
                result = subprocess.run(command, cwd=workspace, env=env, capture_output=True, encoding="utf-8",
                                        errors="replace", timeout=budget_ms / 1000 + 5)
            finally:
                server.shutdown()
        (target / "stdout.txt").write_text(result.stdout, encoding="utf-8")
        (target / "stderr.txt").write_text(result.stderr, encoding="utf-8")
        if provider.candidates:
            (target / "candidates.json").write_text(json.dumps(provider.candidates, indent=2) + "\n", encoding="utf-8")
        observed = json.loads(result.stdout)
        if system.startswith("auto-resume") and "MATCH competitor setup 2.4.6 function" not in result.stderr:
            raise RuntimeError(f"Competitor setup was not observed: {target}")
        recovery = observed if loop_watch else None
        diagnostics = (observed["attempts"][0]["diagnostics"] if recovery else observed["diagnostics"])
        if (diagnostics is None and task != "silence") or not provider.work_requests:
            raise RuntimeError(f"Agent did not emit usable events: {target}")
        if provider.model_errors:
            raise RuntimeError(f"The real model returned an infrastructure error: {target}")
        verdict = verify(workspace, task)
        if verdict == 2:
            raise RuntimeError(f"Verifier could not run: {target}")
        verified = verdict == 0
        if task == "late-proof" or system in ("loop-watch-v011", "loop-watch-live", *IDLE_SYSTEMS):
            verified = verified and bool(recovery and recovery["outcome"] in ("completed", "recovered"))
        return {
            "task": task, "system": system, "iteration": iteration, "verified": verified,
            "artifactPassed": verdict == 0,
            "requests": provider.requests, "redirected": provider.redirected, "exitCode": result.returncode,
            "generatedRequests": provider.model_requests,
            "timedOut": observed.get("execution", {}).get("status") == "timed-out",
            **({"requestsAfterWrite": provider.requests_after_write} if task in POST_WRITE_TASKS else {}),
            **({"attempts": len(recovery["attempts"]), "outcome": recovery["outcome"],
                "finalCheck": recovery["attempts"][-1]["check"]["status"],
                "durationMs": recovery["durationMs"],
                "initialEnd": recovery["attempts"][0]["execution"]["status"],
                "initialDurationMs": recovery["attempts"][0]["execution"]["durationMs"],
                "continuedSession": any(item.get("continuedSession") for item in recovery["attempts"]),
                "stoppedOnLivePass": any(item.get("liveVerification", {}).get("stoppedOnPass") for item in recovery["attempts"]),
                "agentTimedOut": any(item["execution"]["status"] == "timed-out" for item in recovery["attempts"])}
               if recovery else {}),
        }


def main(args):
    binary = args.opencode.resolve(strict=True)
    package = args.package_dir.resolve(strict=True)
    legacy_package = args.legacy_package_dir.resolve(strict=True) if args.legacy_package_dir else None
    plugin = args.plugin_dir.resolve(strict=True) if args.plugin_dir else None
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    trials = [(task, system, iteration) for iteration in range(1, args.repeat + 1) for task in args.tasks
              for system in args.systems[iteration % len(args.systems):] + args.systems[:iteration % len(args.systems)]]

    def run(spec):
        task, system, iteration = spec
        return run_trial(binary, package, legacy_package, plugin, output, task, system, iteration,
                         args.budget_ms, args.model_url, args.resume_session)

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
        "competitor": json.loads((plugin / "package.json").read_text(encoding="utf-8"))["version"] if plugin else None,
        "budgetMs": args.budget_ms, "scriptedProvider": not args.model_url, "repeat": args.repeat, "fastOptions": FAST_OPTIONS,
        "advancedAttemptLimitMs": None if args.model_url or all(task in POST_WRITE_TASKS for task in args.tasks)
                                  else SCRIPTED_ATTEMPT_MS,
        **({"verifyReserveMs": VERIFY_RESERVE_MS} if any(system in (*RESERVED_SYSTEMS, *IDLE_SYSTEMS) for system in args.systems) else {}),
        **({"idlePlans": {"idleTimeoutMs": IDLE_TIMEOUT_MS, "idleStartupTimeoutMs": IDLE_STARTUP_TIMEOUT_MS,
                         "attemptTimeoutMs": SCRIPTED_ATTEMPT_MS, "fastAttemptTimeoutMs": FAST_ATTEMPT_MS}}
           if any(system in IDLE_SYSTEMS for system in args.systems) else {}),
        **({"liveVerifyIntervalMs": LIVE_VERIFY_INTERVAL_MS} if "loop-watch-live" in args.systems else {}),
        **({"recoveryModel": args.model_label, "faultInjection": True,
            "generation": "structured file contents written through OpenCode"} if args.model_url else {}),
        "summary": summary, "trials": results,
    }
    text = json.dumps(report, indent=2)
    (output / "summary.json").write_text(text + "\n", encoding="utf-8")
    print(text)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--check"]:
        task = sys.argv[2]
        verdict = verify(Path.cwd(), task, include_feedback=True)
        if verdict == 1 and task not in REPAIRS:
            print(json.dumps({"hint": "Verify that answer.json exists and contains the calculated numeric sum."}))
        sys.exit(verdict)
    if sys.argv[1:2] == ["--worker"]:
        sys.exit(worker(*sys.argv[2:]))
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("opencode", type=Path)
    parser.add_argument("--plugin-dir", type=Path, help="Extracted opencode-auto-resume npm package for competitor arms")
    parser.add_argument("--package-dir", type=Path, default=ROOT)
    parser.add_argument("--legacy-package-dir", type=Path, help="Use the extracted older package for the loop-watch baseline")
    parser.add_argument("--model-url", help="Local llama.cpp URL for real generation once a fault is cleared")
    parser.add_argument("--resume-session", action="store_true", help="Continue the native OpenCode session with loop-watch-idle")
    parser.add_argument("--model-label", default="qwen3-local", help="Model identifier recorded in the report")
    parser.add_argument("--output", type=Path, default=Path("results/recovery-match"))
    parser.add_argument("--tasks", nargs="+", choices=tuple(TASKS), default=list(DEFAULT_TASKS))
    parser.add_argument("--systems", nargs="+", choices=SYSTEMS, default=list(DEFAULT_SYSTEMS))
    parser.add_argument("--repeat", type=int, default=2)
    parser.add_argument("--jobs", type=int, default=1)
    parser.add_argument("--budget-ms", type=int, default=25_000)
    args = parser.parse_args()
    versions = {BASELINE_VERSIONS[system] for system in args.systems if system in BASELINE_VERSIONS}
    if versions:
        if not args.legacy_package_dir or len(versions) != 1:
            parser.error("Select one versioned baseline and pass its extracted package with --legacy-package-dir")
        manifest = args.legacy_package_dir / "package.json"
        if not manifest.is_file() or json.loads(manifest.read_text(encoding="utf-8")).get("version") not in versions:
            parser.error(f"--legacy-package-dir must point to Loop Watch {next(iter(versions))}")
    if any(system.startswith("auto-resume") for system in args.systems) and not args.plugin_dir:
        parser.error("--plugin-dir is required for OpenCode Auto Resume")
    if args.model_url:
        url = urlparse(args.model_url)
        if url.scheme != "http" or url.hostname != "127.0.0.1" or url.path not in ("", "/"):
            parser.error("--model-url must be a loopback HTTP origin")
        args.model_url = args.model_url.rstrip("/")
    main(args)
