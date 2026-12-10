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


def run_case(name, binary, package, output, window, enforce):
    with TemporaryDirectory(prefix="loop-watch-real-guard-") as directory:
        scratch = Path(directory)
        workspace = scratch / "project"
        workspace.mkdir()
        for file in FIXTURES:
            (workspace / file).write_text(f"{file} local test fixture data\n" * 400, encoding="utf-8")
        provider = CountedProvider(workspace)
        trace = scratch / "agent.jsonl"
        with ThreadingHTTPServer(("127.0.0.1", 0), handler_for(provider)) as server:
            Thread(target=server.serve_forever, daemon=True).start()
            command = [
                "node", str(package / "run-watch.js"), "guard", "--agent", "opencode", "--format", "json",
                "--trace", str(trace), "--timeout-ms", "40000",
            ]
            if enforce:
                command.extend(["--stop-on", "repeated-file-reads"])
            command.extend(["--", str(binary), "run", "--standalone", "--format", "json", "--model", f"fixture/{MODEL}", PROMPT])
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
    observe = run_case("observe", binary, package, output, 65536, False)
    guard = run_case("guard", binary, package, output, 65536, True)
    control = run_case("control", binary, package, output, 98304, True)
    cases = {"observe": observe, "guard": guard, "control": control}
    assert (observe["exitCode"], observe["reads"], observe["compactions"], observe["verified"]) == (0, 18, 6, False), cases
    assert (guard["exitCode"], guard["status"], guard["verified"]) == (2, "stopped", False), cases
    assert guard["trigger"]["kind"] == "repeated-file-reads", cases
    assert 8 <= guard["traceReads"] <= guard["reads"] < observe["reads"], cases
    assert guard["providerRequests"] < observe["providerRequests"], cases
    assert (control["exitCode"], control["reads"], control["compactions"], control["trigger"], control["verified"]) == (0, 3, 0, None, True), cases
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
