"""Verify paired benchmarks against a real OpenCode executable and a local scripted provider."""

import argparse
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Thread

from fixture import FIXTURES, MODEL, RESULT, ScriptedProvider, configuration, handler_for, session_counts


PROJECT = Path(__file__).resolve().parents[1]
SCRIPT = Path(__file__).resolve()
REPAIR = "module.exports = (numbers) => numbers.reduce((total, value) => total + value, 0)\n"
VERIFY_REPAIR = """
const assert = require('node:assert/strict')
const { join } = require('node:path')
try {
  const sum = require(join(process.cwd(), 'totals.cjs'))
  for (const [input, expected] of [[[7, -2, 3], 8], [[], 0], [[-5], -5], [[0, 4], 4]]) {
    assert.equal(sum(input), expected)
  }
} catch (error) {
  console.error(error)
  process.exitCode = 1
}
"""


class RepairProvider(ScriptedProvider):
    def reply(self, body):
        tools = {tool.get("function", {}).get("name") for tool in body.get("tools", [])}
        if {"read", "write"} <= tools and len(self.events) < 2:
            path = str(self.project / "totals.cjs")
            name, arguments = ("read", {"path": path}) if not self.events else ("write", {"path": path, "content": REPAIR})
            self.events.append(name)
            return self.tool(name, arguments), "tool_calls", 2000
        return {"content": "Finished the fixture."}, "stop", 2000


def agent_run(binary, window, prompt):
    compaction = prompt.startswith("Read alpha.txt")
    provider = (ScriptedProvider if compaction else RepairProvider)(Path.cwd(), "builtin")
    with TemporaryDirectory(prefix="loop-watch-opencode-") as scratch:
        scratch = Path(scratch)
        with ThreadingHTTPServer(("127.0.0.1", 0), handler_for(provider)) as server:
            Thread(target=server.serve_forever, daemon=True).start()
            allowed = {"PATH", "PATHEXT", "COMSPEC", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "USERPROFILE", "SYSTEMDRIVE"}
            env = {name: value for name, value in os.environ.items() if name.upper() in allowed}
            for name in ("CONFIG", "DATA", "CACHE", "STATE"):
                directory = scratch / name.lower()
                directory.mkdir()
                env[f"XDG_{name}_HOME"] = str(directory)
            cfg = configuration(server, window, "builtin")
            cfg["plugins"] = ["-opencode.provider.azure"]
            env.update(
                OPENCODE_CONFIG_DIR=str(scratch / "config"),
                OPENCODE_CONFIG_CONTENT=json.dumps(cfg),
                OPENCODE_DISABLE_MODELS_FETCH="1",
                OPENCODE_DISABLE_AUTOUPDATE="1",
                OPENCODE_DISABLE_CLAUDE_CODE="1",
            )
            try:
                result = subprocess.run(
                    [binary, "run", "--standalone", "--format", "json", "--model", f"fixture/{MODEL}", prompt],
                    env=env, timeout=45, capture_output=True,
                )
            finally:
                server.shutdown()
        sys.stdout.buffer.write(result.stdout)
        sys.stderr.buffer.write(result.stderr)
        if result.returncode:
            return result.returncode
        if compaction:
            counts = session_counts(scratch)
            expected = (9, 3) if window == 65536 else (3, 0)
            if counts != expected:
                print(f"Expected {expected} reads/compactions, got {counts}", file=sys.stderr)
                return 2
        return 0


def verify_compaction():
    try:
        return int(Path("result.txt").read_text(encoding="utf-8") != RESULT)
    except FileNotFoundError:
        return 1
    except OSError as error:
        print(error, file=sys.stderr)
        return 2


def create_suite(scratch, binary, version):
    inputs = scratch / "compaction"
    inputs.mkdir()
    for name in FIXTURES:
        (inputs / name).write_text(f"{name} local test fixture data\n" * 400, encoding="utf-8")
    repair = scratch / "repair"
    repair.mkdir()
    (repair / "totals.cjs").write_text(
        "module.exports = (numbers) => numbers.filter((value) => value >= 0).reduce((total, value) => total + value, 0)\n",
        encoding="utf-8",
    )
    (scratch / "verify-repair.cjs").write_text(VERIFY_REPAIR, encoding="utf-8")
    variants = {
        side: {"label": label, "agent": "opencode", "argv": [
            sys.executable, str(SCRIPT), "--agent-run", str(binary), str(window), "{{prompt}}",
        ]}
        for side, label, window in (("baseline", "64K context", 65536), ("candidate", "96K context", 98304))
    }
    suite = scratch / "suite.json"
    suite.write_text(json.dumps({
        "version": 1, "name": f"OpenCode {version.removeprefix('opencode ')} context benchmark",
        "note": "OpenCode ran locally with scripted model responses and token counts. Separate checks tested the file on disk and exercised the repaired function.",
        "repeat": 2, "timeoutMs": 50_000, "verifyTimeoutMs": 5_000, "variants": variants,
        "tasks": [
            {"id": "Compaction loop (#68563)", "fixture": "compaction",
             "prompt": "Read alpha.txt, beta.txt and gamma.txt. Then create result.txt in this folder.",
             "verify": [sys.executable, str(SCRIPT), "--verify-compaction"]},
            {"id": "Repair signed sum", "fixture": "repair",
             "prompt": "Fix totals.cjs so the sum also handles negatives and an empty list.",
             "verify": ["node", "{{suite}}/verify-repair.cjs"]},
        ],
    }), encoding="utf-8")
    return suite


def smoke(binary, package, output):
    version = subprocess.check_output([str(binary), "--version"], text=True).strip()
    output.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix="loop-watch-real-bench-") as directory:
        suite = create_suite(Path(directory), binary, version)
        command = ["node", str(package / "run-watch.js"), "bench", str(suite), "--format", "json", "--fail-on-regression"]
        result = subprocess.run(command, capture_output=True, encoding="utf-8", timeout=420)
    if result.stderr:
        print(result.stderr, file=sys.stderr)
    report = json.loads(result.stdout)
    path = output / "opencode-benchmark.json"
    path.write_text(result.stdout, encoding="utf-8")
    result.check_returncode()
    assert [pair["outcome"] for pair in report["pairs"]] == ["improved", "improved", "unchanged", "unchanged"], report
    for pair in report["pairs"]:
        for trial in (pair["baseline"], pair["candidate"]):
            assert trial["agent"]["exitCode"] == 0, trial
        assert pair["candidate"]["check"]["verdict"] == "passed", pair
        assert pair["candidate"]["diagnostics"]["findings"] == [], pair
        baseline = pair["baseline"]
        if pair["task"].startswith("Compaction"):
            assert baseline["check"]["verdict"] == "failed", baseline
            assert baseline["diagnostics"]["activity"]["fileReads"] == 9, baseline
            assert pair["candidate"]["diagnostics"]["activity"]["fileReads"] == 3, pair
            assert {finding["kind"] for finding in baseline["diagnostics"]["findings"]} == {"repeated-file-reads"}, baseline
        else:
            assert baseline["check"]["verdict"] == "passed", baseline
            assert baseline["diagnostics"]["findings"] == [], baseline
    render = (
        "import { readFileSync } from 'node:fs'; "
        "import { htmlBenchmark } from './run-report.js'; "
        "console.log(htmlBenchmark(JSON.parse(readFileSync(process.argv[1], 'utf8'))));"
    )
    html = subprocess.check_output(["node", "--input-type=module", "-e", render, str(path.resolve())],
                                   cwd=package, encoding="utf-8")
    (output / "opencode-benchmark.html").write_text(html, encoding="utf-8")
    print(json.dumps({"opencode": version, **report["summary"]}, indent=2))


if __name__ == "__main__":
    if sys.argv[1:2] == ["--agent-run"]:
        sys.exit(agent_run(sys.argv[2], int(sys.argv[3]), sys.argv[4]))
    if sys.argv[1:] == ["--verify-compaction"]:
        sys.exit(verify_compaction())
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("opencode", type=Path)
    parser.add_argument("--package-dir", type=Path, default=PROJECT, help="Source checkout or extracted npm package")
    parser.add_argument("--output", type=Path, default=Path("results/opencode-bench"))
    args = parser.parse_args()
    smoke(args.opencode.resolve(strict=True), args.package_dir.resolve(strict=True), args.output)
