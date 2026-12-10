"""Verify a clean Codex exec JSONL stream from a scripted loopback provider."""

import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from shutil import copyfile
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread


PROJECT = Path(__file__).resolve().parents[1]


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        return

    def do_GET(self):
        if self.path.split("?", 1)[0] != "/v1/models":
            self.send_error(404)
            return
        self.send("application/json", b'{"models":[]}')

    def send(self, content_type, body):
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if self.path != "/v1/responses":
            self.send_error(404)
            return
        self.rfile.read(int(self.headers["Content-Length"]))
        item = {"type": "message", "role": "assistant", "id": "msg_done",
                "content": [{"type": "output_text", "text": "Finished the fixture."}]}
        usage = {"input_tokens": 1200, "input_tokens_details": {"cached_tokens": 200},
                 "output_tokens": 42, "output_tokens_details": None, "total_tokens": 1242}
        events = [
            {"type": "response.created", "response": {"id": "fixture_response"}},
            {"type": "response.output_item.done", "item": item},
            {"type": "response.completed", "response": {"id": "fixture_response", "usage": usage}},
        ]
        self.send("text/event-stream", "".join(f"data: {json.dumps(event)}\n\n" for event in events).encode())

def run(codex, output, guard):
    with TemporaryDirectory(prefix="loop-watch-codex-") as tmp:
        project = Path(tmp)
        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
            Thread(target=server.serve_forever, daemon=True).start()
            executable = ["node", str(codex)] if codex.suffix == ".js" else [str(codex)]
            settings = {
                "model_provider": "loop_fixture",
                "model_providers.loop_fixture.name": "Loop Watch fixture",
                "model_providers.loop_fixture.base_url": f"http://127.0.0.1:{server.server_port}/v1",
                "model_providers.loop_fixture.wire_api": "responses",
            }
            config = [arg for name, value in settings.items() for arg in ("-c", f"{name}={json.dumps(value)}")]
            command = [*executable, "exec", "--json", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check",
                       "--sandbox", "read-only", "--cd", str(project), "--model", "fixture-model", *config,
                       "Run the fixture operations."]
            guard_trace = project / "guard.jsonl"
            if guard:
                command = ["node", str(PROJECT / "run-watch.js"), "guard", "--agent", "codex",
                           "--stop-on", "repeated-launch-failure", "--timeout-ms", "45000",
                           "--format", "json", "--trace", str(guard_trace), "--", *command]
            try:
                result = subprocess.run(
                    command, cwd=project, capture_output=True, encoding="utf-8", errors="replace", timeout=55,
                )
            finally:
                server.shutdown()

        trace = output / "control.jsonl"
        if guard:
            copyfile(guard_trace, trace)
        else:
            trace.write_text(result.stdout, encoding="utf-8")
        (output / "control.stderr.txt").write_text(result.stderr, encoding="utf-8")
        result.check_returncode()
        if guard:
            outcome = json.loads(result.stdout)
            (output / "control.guard.json").write_text(result.stdout, encoding="utf-8")
            assert outcome["execution"]["status"] == "exited" and outcome["trigger"] is None, outcome
            assert outcome["diagnostics"]["status"] == "completed" and not outcome["diagnostics"]["findings"], outcome
            print(result.stdout)
            return
        rendered = subprocess.run(
            ["node", str(PROJECT / "run-watch.js"), "--agent", "codex", "--format", "json", str(trace)],
            capture_output=True, encoding="utf-8", check=True,
        )
        report = json.loads(rendered.stdout)
        (output / "control.report.json").write_text(rendered.stdout, encoding="utf-8")
        assert report["status"] == "completed" and report["activity"]["commands"] == 0 and not report["findings"], report
        print(rendered.stdout)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("codex", type=Path, help="Codex binary or the npm CLI's codex.js entrypoint")
    parser.add_argument("--guard", action="store_true", help="Check that the live guard allows a clean run to complete")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    output = args.output or Path("results/codex-guard" if args.guard else "results/codex-smoke")
    output.mkdir(parents=True, exist_ok=True)
    run(args.codex.resolve(strict=True), output.resolve(), args.guard)
