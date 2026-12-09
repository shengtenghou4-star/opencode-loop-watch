"""Use a real OpenCode headless run to verify the read and test diagnostics."""

import argparse
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread

from fixture import MODEL, ScriptedProvider, configuration, handler_for


PROJECT = Path(__file__).resolve().parents[1]


class Commands(ScriptedProvider):
    def __init__(self, project, commands):
        super().__init__(project, "shell")
        self.commands = iter(commands)

    def reply(self, body):
        names = {tool.get("function", {}).get("name") for tool in body.get("tools", [])}
        if "shell" not in names:
            return {"content": "Loop Watch fixture"}, "stop", 1000
        command = next(self.commands, None)
        if command is None:
            return {"content": "Finished the fixture."}, "stop", 1000
        self.events.append(command)
        arguments = {"command": command, "workdir": str(self.project)}
        return self.tool("shell", arguments), "tool_calls", 1100


def run(binary, output, loop):
    case = "loop" if loop else "control"
    with TemporaryDirectory(prefix="loop-watch-headless-") as tmp:
        scratch = Path(tmp)
        project = scratch / "project"
        project.mkdir()
        names = ("alpha.txt", "beta.txt")
        for name in names:
            (project / name).write_text(f"Unchanged fixture data for {name}\n", encoding="utf-8")
        test_value = 1 if loop else 2
        (project / "fixture.test.cjs").write_text(
            "const test = require('node:test'); const assert = require('node:assert/strict'); "
            f"test('fixture test', () => assert.equal({test_value}, 2))\n", encoding="utf-8",
        )
        read = "Get-Content -LiteralPath" if os.name == "nt" else "cat"
        count = 3 if loop else 1
        commands = [f"{read} '{name}'" for name in names] * count + ["node --test fixture.test.cjs"] * count
        provider = Commands(project, commands)
        with ThreadingHTTPServer(("127.0.0.1", 0), handler_for(provider)) as server:
            Thread(target=server.serve_forever, daemon=True).start()
            allowed = {"SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "TEMP", "TMP", "PATH", "PATHEXT", "COMSPEC", "USERPROFILE"}
            env = {name: value for name, value in os.environ.items() if name.upper() in allowed}
            for name in ("CONFIG", "DATA", "CACHE", "STATE"):
                folder = scratch / name.lower()
                folder.mkdir()
                env[f"XDG_{name}_HOME"] = str(folder)
            config = configuration(server, 98304, "shell")
            config["plugins"] = ["-opencode.provider.azure"]
            env.update(OPENCODE_CONFIG_DIR=str(scratch / "config"), OPENCODE_CONFIG_CONTENT=json.dumps(config),
                       OPENCODE_DISABLE_MODELS_FETCH="1", OPENCODE_DISABLE_AUTOUPDATE="1", OPENCODE_DISABLE_CLAUDE_CODE="1")
            try:
                result = subprocess.run(
                    [str(binary), "run", "--standalone", "--format", "json", "--model", f"fixture/{MODEL}", "Run fixture."],
                    cwd=project, env=env, timeout=45, capture_output=True, encoding="utf-8", errors="replace",
                )
            finally:
                server.shutdown()
        trace = output / f"{case}.jsonl"
        trace.write_text(result.stdout, encoding="utf-8")
        (output / f"{case}.stderr.txt").write_text(result.stderr, encoding="utf-8")
        result.check_returncode()
        command = ["node", str(PROJECT / "run-watch.js"), "--agent", "opencode", str(trace), "--format"]
        report = subprocess.check_output([*command, "json"], text=True, encoding="utf-8")
        (output / f"{case}.report.json").write_text(report, encoding="utf-8")
        page = subprocess.check_output([*command, "html"], text=True, encoding="utf-8")
        (output / f"{case}.report.html").write_text(page, encoding="utf-8")
        findings = {finding["kind"] for finding in json.loads(report)["findings"]}
        assert findings == ({"repeated-file-reads", "repeated-test-failure"} if loop else set()), report
        print(report)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("opencode", type=Path)
    parser.add_argument("--output", type=Path, default=Path("results/opencode-run-smoke"))
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    for loop in (True, False):
        run(args.opencode.resolve(strict=True), args.output.resolve(), loop)
