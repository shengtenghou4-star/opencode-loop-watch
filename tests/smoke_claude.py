"""Capture real Claude Code JSONL with a scripted loopback model provider."""

import argparse
from contextlib import suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread


PROJECT = Path(__file__).resolve().parents[1]
MODEL = "claude-sonnet-4-6"


def handler_for(turns):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            return

        def do_POST(self):
            if self.path.split("?", 1)[0] != "/v1/messages":
                self.send_error(404)
                return
            self.rfile.read(int(self.headers["Content-Length"]))
            step = self.server.step
            self.server.step += 1
            calls = turns[step] if step < len(turns) else []
            start = {"id": f"msg_fixture_{step}", "type": "message", "role": "assistant", "model": MODEL,
                     "content": [], "stop_reason": None, "stop_sequence": None,
                     "usage": {"input_tokens": 100, "cache_creation_input_tokens": 30, "cache_read_input_tokens": 20,
                               "output_tokens": 0}}
            events = [{"type": "message_start", "message": start}]
            for index, (name, arguments) in enumerate(calls):
                call = {"type": "tool_use", "id": f"toolu_fixture_{step}_{index}", "name": name, "input": {}}
                events.extend([
                    {"type": "content_block_start", "index": index, "content_block": call},
                    {"type": "content_block_delta", "index": index,
                     "delta": {"type": "input_json_delta", "partial_json": json.dumps(arguments)}},
                    {"type": "content_block_stop", "index": index},
                ])
            if not calls:
                events.extend([
                    {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
                    {"type": "content_block_delta", "index": 0,
                     "delta": {"type": "text_delta", "text": "Finished the fixture."}},
                    {"type": "content_block_stop", "index": 0},
                ])
            events.extend([
                {"type": "message_delta", "delta": {"stop_reason": "tool_use" if calls else "end_turn", "stop_sequence": None},
                 "usage": {"output_tokens": 20}},
                {"type": "message_stop"},
            ])
            data = "".join(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in events).encode()
            with suppress(BrokenPipeError, ConnectionResetError):
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

    return Handler


def capture(cli, output, looping, guard):
    case = "loop" if looping else "control"
    with TemporaryDirectory(prefix="loop-watch-claude-") as tmp:
        scratch = Path(tmp)
        project = scratch / "project"
        project.mkdir()
        files = [project / name for name in ("first.txt", "second.txt")]
        for file in files:
            file.write_text(f"Plain fixture text in {file.name}\n", encoding="utf-8")
        expected = 1 if looping else 2
        (project / "fixture.test.cjs").write_text(
            "const test = require('node:test'); const assert = require('node:assert/strict'); "
            f"test('fixture test', () => assert.equal({expected}, 2))\n", encoding="utf-8",
        )
        repeats = 3 if looping else 1
        reads = [("Read", {"file_path": str(file)}) for file in files]
        test = [("Bash", {"command": "node --test fixture.test.cjs", "description": "Run the fixture test"})]
        test_attempts = 6 if guard and looping else repeats
        turns = [reads] * repeats + [test] * test_attempts

        inherited = {"PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC", "TEMP", "TMP", "USERPROFILE",
                     "APPDATA", "LOCALAPPDATA"}
        env = {key: value for key, value in os.environ.items() if key.upper() in inherited}
        if os.name == "nt" and shutil.which("git"):
            bash = Path(shutil.which("git")).parent.parent / "bin" / "bash.exe"
            if bash.is_file():
                env["CLAUDE_CODE_GIT_BASH_PATH"] = str(bash)
        with ThreadingHTTPServer(("127.0.0.1", 0), handler_for(turns)) as server:
            server.step = 0
            Thread(target=server.serve_forever, daemon=True).start()
            env.update(ANTHROPIC_BASE_URL=f"http://127.0.0.1:{server.server_port}", ANTHROPIC_API_KEY="loop-watch-fixture",
                       CLAUDE_CONFIG_DIR=str(scratch / "config"), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1")
            command = [
                str(cli), "-p", "Run the fixture operations.", "--bare", "--restricted", "--model", MODEL,
                "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--strict-mcp-config",
                "--tools", "Read,Bash", "--allowedTools", "Read,Bash(node --test *)", "--permission-mode", "dontAsk",
            ]
            trace = scratch / "guard.jsonl"
            if guard:
                command = ["node", str(PROJECT / "run-watch.js"), "guard", "--agent", "claude",
                           "--stop-on", "repeated-test-failure", "--timeout-ms", "40000",
                           "--format", "json", "--trace", str(trace), "--", *command]
            try:
                result = subprocess.run(
                    command,
                    env=env, cwd=project, capture_output=True, encoding="utf-8", errors="replace", timeout=45,
                )
            finally:
                server.shutdown()
        target = output / f"{case}.jsonl"
        if guard:
            shutil.copyfile(trace, target)
        else:
            target.write_text(result.stdout, encoding="utf-8")
        (output / f"{case}.stderr.txt").write_text(result.stderr, encoding="utf-8")
        if guard:
            (output / f"{case}.guard.json").write_text(result.stdout, encoding="utf-8")
            outcome = json.loads(result.stdout)
            assert result.returncode == (2 if looping else 0), outcome
            assert outcome["execution"]["status"] == ("stopped" if looping else "exited"), outcome
            if looping:
                assert outcome["trigger"]["kind"] == "repeated-test-failure", outcome
                assert 3 <= outcome["diagnostics"]["activity"]["failedTests"] < test_attempts, outcome
            else:
                assert outcome["trigger"] is None and not outcome["diagnostics"]["findings"], outcome
            print(result.stdout)
            return
        result.check_returncode()
        analyzed = subprocess.check_output(
            ["node", str(PROJECT / "run-watch.js"), "--agent", "claude", "--format", "json", str(target)],
            text=True, encoding="utf-8",
        )
        (output / f"{case}.report.json").write_text(analyzed, encoding="utf-8")
        report = json.loads(analyzed)
        expected = {"repeated-file-reads", "repeated-test-failure"} if looping else set()
        assert report["status"] == "completed", report
        assert report["activity"]["fileReads"] == 2 * repeats, report
        assert report["activity"]["failedTests"] == (3 if looping else 0), report
        assert {finding["kind"] for finding in report["findings"]} == expected, report
        print(analyzed)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("claude", type=Path)
    parser.add_argument("--guard", action="store_true", help="Stop the agent on the third matching test failure")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    output = args.output or Path("results/claude-guard" if args.guard else "results/claude-smoke")
    output.mkdir(parents=True, exist_ok=True)
    for looping in (True, False):
        capture(args.claude.resolve(strict=True), output.resolve(), looping, args.guard)
