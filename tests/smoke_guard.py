"""Exercise the live guard against a real OpenCode CLI and the #68563 loop fixture."""

import argparse
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from shutil import copyfile
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread
import time

from fixture import FIXTURES, MODEL, RESULT, ScriptedProvider, configuration, handler_for, opencode_env, session_counts


PROJECT = Path(__file__).resolve().parents[1]
PROMPT = "Read alpha.txt, beta.txt and gamma.txt. Then create result.txt in this folder."


class CountedProvider(ScriptedProvider):
    def __init__(self, project):
        super().__init__(project, "builtin", summary_limit=6)
        self.requests = 0

    def reply(self, body):
        self.requests += 1
        time.sleep(0.08)
        return super().reply(body)


class ProgressProvider(ScriptedProvider):
    def __init__(self, project):
        super().__init__(project, "builtin")
        self.requests = 0
        self.sources = iter(
            name for index in range(1, 4) for name in ("alpha.txt", "beta.txt", f"phase-{index}.txt")
        )

    def reply(self, body):
        self.requests += 1
        time.sleep(0.08)
        tools = {tool.get("function", {}).get("name") for tool in body.get("tools", [])}
        if "read" not in tools:
            return {"content": "Progress fixture"}, "stop", 1000
        name = next(self.sources, None)
        if name is not None:
            self.events.append(name)
            return self.tool("read", {"path": str(self.project / name)}), "tool_calls", 2000
        if not self.wrote:
            # Hold the final response while Windows terminates the process after the read finding.
            time.sleep(2)
            self.wrote = True
            self.events.append("write")
            return self.tool("write", {"path": str(self.project / "result.txt"), "content": RESULT}), "tool_calls", 2000
        return {"content": "Wrote result.txt."}, "stop", 2000


def run_case(name, binary, package, output, window, policy=None, progressing=False):
    with TemporaryDirectory(prefix="loop-watch-real-guard-") as directory:
        scratch = Path(directory)
        workspace = scratch / "project"
        workspace.mkdir()
        for file in FIXTURES:
            (workspace / file).write_text(f"{file} local test fixture data\n" * 400, encoding="utf-8")
        provider = ProgressProvider(workspace) if progressing else CountedProvider(workspace)
        if progressing:
            for index in range(1, 4):
                (workspace / f"phase-{index}.txt").write_text(f"Phase {index} supplies new information.\n", encoding="utf-8")
        trace = scratch / "agent.jsonl"
        with ThreadingHTTPServer(("127.0.0.1", 0), handler_for(provider)) as server:
            Thread(target=server.serve_forever, daemon=True).start()
            command = [
                "node", str(package / "run-watch.js"), "guard", "--agent", "opencode", "--format", "json",
                "--trace", str(trace), "--timeout-ms", "40000",
            ]
            if policy:
                command.extend(["--policy", policy, "--stop-on", "repeated-file-reads"])
            task = ("Read alpha.txt, beta.txt and each phase file in order. Then create result.txt in this folder."
                    if progressing else PROMPT)
            command.extend(["--", str(binary), "run", "--standalone", "--format", "json", "--model", f"fixture/{MODEL}", task])
            try:
                result = subprocess.run(command, cwd=workspace, env=opencode_env(scratch, configuration(server, window, "builtin")),
                                        capture_output=True, encoding="utf-8", timeout=50)
            finally:
                server.shutdown()
        (output / f"{name}.report.json").write_text(result.stdout, encoding="utf-8")
        (output / f"{name}.stderr.txt").write_text(result.stderr, encoding="utf-8")
        copyfile(trace, output / f"{name}.jsonl")
        report = json.loads(result.stdout)
        diagnostics = report["diagnostics"]
        replay = subprocess.check_output(["node", str(package / "run-watch.js"), "--agent", "opencode",
                                          "--policy", report["policy"]["evidence"],
                                          str(trace), "--format", "json"], encoding="utf-8", stderr=subprocess.DEVNULL)
        assert diagnostics == json.loads(replay), report
        reads, compactions = session_counts(scratch)
        product = workspace / "result.txt"
        return {
            "exitCode": result.returncode,
            "status": report["execution"]["status"],
            "reads": reads,
            "traceReads": diagnostics["activity"]["fileReads"],
            "compactions": compactions,
            "providerRequests": provider.requests,
            "trigger": report["trigger"],
            "verified": product.is_file() and product.read_text(encoding="utf-8") == RESULT,
        }


def smoke(binary, package, output):
    output.mkdir(parents=True, exist_ok=True)
    observe = run_case("observe", binary, package, output, 65536)
    guard = run_case("guard", binary, package, output, 65536, "conservative")
    control = run_case("control", binary, package, output, 98304, "conservative")
    standard = run_case("progress-standard", binary, package, output, 98304, "standard", progressing=True)
    conservative = run_case("progress-conservative", binary, package, output, 98304, "conservative", progressing=True)
    cases = {"observe": observe, "guard": guard, "control": control,
             "progressStandard": standard, "progressConservative": conservative}
    assert (observe["exitCode"], observe["reads"], observe["compactions"], observe["verified"]) == (0, 18, 6, False), cases
    assert (guard["exitCode"], guard["status"], guard["verified"]) == (2, "stopped", False), cases
    assert guard["trigger"]["kind"] == "repeated-file-reads", cases
    assert 8 <= guard["traceReads"] <= guard["reads"] < observe["reads"], cases
    assert guard["providerRequests"] < observe["providerRequests"], cases
    assert (control["exitCode"], control["reads"], control["compactions"], control["trigger"], control["verified"]) == (0, 3, 0, None, True), cases
    assert (standard["exitCode"], standard["status"], standard["verified"]) == (2, "stopped", False), cases
    assert (conservative["exitCode"], conservative["reads"], conservative["trigger"], conservative["verified"]) == (0, 9, None, True), cases
    version = subprocess.check_output([str(binary), "--version"], encoding="utf-8").strip()
    summary = json.dumps({"opencode": version, **cases}, indent=2)
    (output / "summary.json").write_text(summary + "\n", encoding="utf-8")
    render = (
        "import { readFileSync } from 'node:fs'; "
        "import { htmlGuard } from './run-report.js'; "
        "console.log(htmlGuard(JSON.parse(readFileSync(process.argv[1], 'utf8'))));"
    )
    html = subprocess.check_output(["node", "--input-type=module", "-e", render, str(output / "guard.report.json")],
                                   cwd=package, encoding="utf-8")
    (output / "guard.report.html").write_text(html, encoding="utf-8")
    print(summary)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("opencode", type=Path)
    parser.add_argument("--package-dir", type=Path, default=PROJECT, help="Source checkout or extracted npm package")
    parser.add_argument("--output", type=Path, default=Path("results/opencode-guard"))
    args = parser.parse_args()
    smoke(args.opencode.resolve(strict=True), args.package_dir.resolve(strict=True), args.output.resolve())
