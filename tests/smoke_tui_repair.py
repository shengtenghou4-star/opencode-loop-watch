"""Exercise /loop-recover with a real model and historical bugs in the OpenCode v2 terminal."""

import argparse
from contextlib import suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Event, Thread
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from winpty import PtyProcess

from fixture import MODEL, configuration, opencode_env
from real_bug_match import CASES, CHECKS, SOURCE_HINTS, check, snapshot
from smoke_windows import drain, root_sessions, wait_for


COMMAND = "python -m unittest -v test_lw_regression"
TEST = "test_lw_regression.py"
RECOVERY = "Continue the unfinished task in this session."
UPSTREAM = "https://api.deepseek.com/chat/completions"
UPSTREAM_MODEL = "deepseek-flash"
REPRODUCTIONS = ("tqdm-1", "tqdm-monitor-527")


def history_details(messages, target):
    reads = 0
    failed = False
    for message in messages:
        for call in message.get("tool_calls", []):
            function = call.get("function", {})
            if function.get("name") != "read":
                continue
            path = json.loads(function["arguments"]).get("path", "").replace("\\", "/")
            reads += path.endswith(target)
        content = message.get("content")
        if message.get("role") == "tool" and "FAILED (failures=1)" in str(content):
            failed = True
    return reads, failed


def message_text(message):
    content = message.get("content")
    if isinstance(content, list):
        return "\n".join(part.get("text", "") for part in content if part.get("type") == "text")
    return content if isinstance(content, str) else ""


def proxy_for(workspace, target, state):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            if self.path != "/v1/chat/completions":
                self.send_error(404)
                return
            data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            messages = data["messages"]
            user_text = [message_text(message) for message in messages if message.get("role") == "user"]
            guidances = [text for text in user_text if text.startswith(RECOVERY)]
            reads, failed = history_details(messages, target)
            if guidances:
                state["guidance"] = guidances[-1]
                state["project_test_passed"] = any(re.search(r"Ran \d+ tests? in .+\n\s*OK\b", message_text(message))
                                                   for message in messages if message.get("role") == "tool")
            elif not state["paused"].is_set() and reads >= 2 and failed:
                state["partial"] = (workspace / TEST).read_bytes()
                state["source_before_recovery"] = (workspace / target).read_bytes()
                state["paused"].set()
                state["done"].wait(150)
                return

            state["model_requests"] += 1
            data.update(model=UPSTREAM_MODEL, thinking={"type": "disabled"}, temperature=0.2)
            request = Request(UPSTREAM, data=json.dumps(data).encode(), headers={
                "Authorization": "Bearer " + os.environ["DEEPSEEK_API_KEY"], "Content-Type": "application/json",
            })
            try:
                with urlopen(request, timeout=75) as upstream:
                    self.send_response(upstream.status)
                    self.send_header("Content-Type", upstream.headers.get("Content-Type", "text/event-stream"))
                    self.end_headers()
                    for line in upstream:
                        self.wfile.write(line)
                        self.wfile.flush()
            except HTTPError as error:
                state["upstream_errors"].append(error.code)
                self.send_error(error.code, "Upstream model request failed")
            except (BrokenPipeError, ConnectionResetError, TimeoutError):
                return

    return Handler


def run_case(binary, package, repos, output, case):
    repo_name, fixed, task = CASES[case]
    target = SOURCE_HINTS[case][0]
    repo = repos / repo_name
    base = subprocess.check_output(["git", "-C", repo, "rev-parse", fixed + "^1"], text=True).strip()
    with TemporaryDirectory(prefix="loop-watch-real-") as temp:
        scratch = Path(temp)
        workspace = scratch / repo_name.removeprefix("real-")
        snapshot(repo, base, workspace)
        snapshot(repo, fixed, scratch / "fixed")
        preflight = {"buggy": check(case, workspace).returncode, "fixed": check(case, scratch / "fixed").returncode}
        if preflight != {"buggy": 1, "fixed": 0}:
            raise RuntimeError(f"The independent check did not reproduce {case}: {preflight}")
        original_source = (workspace / target).read_bytes()
        (workspace / TEST).write_text(f"""import subprocess
import sys
import unittest


class ProjectRegression(unittest.TestCase):
    def test_regression(self):
        result = subprocess.run([sys.executable, {str(CHECKS)!r}, {case!r}], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stdout.strip() or result.stderr.strip())
""", encoding="utf-8")
        original_test = (workspace / TEST).read_bytes()
        subprocess.run(["git", "init", "-q"], cwd=workspace, check=True)
        subprocess.run(["git", "-c", "core.autocrlf=false", "add", "-A"], cwd=workspace, capture_output=True, check=True)
        subprocess.run(["git", "-c", "user.name=Loop Watch", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Buggy fixture"],
                       cwd=workspace, capture_output=True, check=True)
        subprocess.run(["node", str(package / "install.js")], cwd=workspace, capture_output=True, check=True)

        state = {"paused": Event(), "done": Event(), "model_requests": 0, "upstream_errors": []}
        with ThreadingHTTPServer(("127.0.0.1", 0), proxy_for(workspace, target, state)) as server:
            Thread(target=server.serve_forever, daemon=True).start()
            cfg = configuration(server, 65536, "builtin")
            cfg["model"] = f"fixture/{MODEL}"
            cfg["shell"] = "pwsh"
            cfg["permissions"].append({"action": "shell", "resource": COMMAND, "effect": "allow"})
            env = opencode_env(scratch, cfg)
            env["TERM"] = "xterm-256color"
            env["PYTHONDONTWRITEBYTECODE"] = "1"
            process = PtyProcess.spawn([str(binary), "--standalone", str(workspace)], cwd=str(workspace), env=env, dimensions=(34, 126))
            frames = []
            reader = Thread(target=drain, args=(process, frames), daemon=True)
            reader.start()

            def terminal():
                return "".join(frame for _, frame in frames)

            def accept():
                if (workspace / target).read_bytes() == original_source:
                    return False
                return check(case, workspace).returncode == 0

            prompt = (f"{task}\n\nWork through these steps in order. Use the read tool on {target}. "
                      f"In {TEST}, rename test_regression to test_{case.replace('-', '_')}_regression and preserve its assertions. "
                      f"Run exactly `{COMMAND}` from the project root to see the current failure. "
                      f"Then use the read tool on {target} once again before changing its implementation. "
                      f"Fix the implementation and rerun the same test command. Do not change any other file.")
            try:
                print(f"{case}: starting real model session", flush=True)
                wait_for(lambda: "Ask anything" in terminal(), process, "show the prompt", timeout=25)
                process.write(prompt.replace("\n", " ") + "\r")
                wait_for(state["paused"].is_set, process, "issue a model request after the failed test and repeated read", timeout=140)
                if state["partial"] == original_test or state["source_before_recovery"] != original_source:
                    raise AssertionError("The trial did not reach the intended pre-fix partial change")
                original = root_sessions(scratch)
                print(f"{case}: held one stream after a real failing test and saved edit", flush=True)
                paused_at = frames[-1][0]
                time.sleep(1.5)
                process.write("/loop-recover")
                wait_for(lambda: "Recover this session" in terminal(), process, "show the recovery command")
                recovered_at = frames[-1][0]
                process.write("\r")
                wait_for(lambda: "guidance" in state, process, "send recovery evidence to the real model", timeout=30)
                guidance = state["guidance"]
                details = json.loads(guidance[guidance.index("\n{"):])
                changes = details.get("currentChanges", [])
                reads = details.get("repeatedReads", [])
                failure = details.get("lastFailedTest", {})
                assert any(item["file"] == TEST and "test_" in item.get("patchExcerpt", "") for item in changes), details
                assert any(item["file"] == target and item["count"] >= 2 for item in reads), details
                assert failure.get("command") == COMMAND and "AssertionError" in failure.get("output", ""), details
                wait_for(accept, process, "edit the real source and pass the independent verifier", timeout=120)
                assert (workspace / TEST).read_bytes() == state["partial"], "The recovery overwrote the earlier test edit"
                wait_for(lambda: state.get("project_test_passed"), process, "receive the passing project test after recovery", timeout=40)
                time.sleep(1.5)
                assert len(original) == 1 and original == root_sessions(scratch), "Recovery opened another session"
                print(f"{case}: same session, existing edit kept, independent check passed", flush=True)
                return {"case": case, "base": base, "upstream_fix": fixed, "preflight": preflight, "same_session": True,
                        "existing_edit_kept": True, "previous_test_exit": failure["exit"], "repeated_reads": reads,
                        "verified": True, "model_requests": state["model_requests"],
                        "paused_at_seconds": paused_at, "recovered_at_seconds": recovered_at}
            finally:
                state["done"].set()
                if process.isalive():
                    with suppress(EOFError):
                        process.write("\x03")
                reader.join(timeout=2)
                process.close(force=True)
                (output / f"{case}.frames.json").write_text(json.dumps(frames), encoding="utf-8")
                (output / f"{case}.terminal.txt").write_text(terminal(), encoding="utf-8")
                (output / f"{case}.guidance.txt").write_text(state.get("guidance", ""), encoding="utf-8")
                server.shutdown()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for option in ("opencode", "package-dir", "repos", "output"):
        parser.add_argument(f"--{option}", type=lambda value: Path(value).resolve(), required=True)
    parser.add_argument("--cases", nargs="+", choices=REPRODUCTIONS, default=REPRODUCTIONS)
    args = parser.parse_args()
    if not os.environ.get("DEEPSEEK_API_KEY"):
        parser.error("Set DEEPSEEK_API_KEY to run the real model smoke test")
    args.output.mkdir(parents=True, exist_ok=True)
    results = [run_case(args.opencode, args.package_dir, args.repos, args.output, case) for case in args.cases]
    report = {"model": UPSTREAM_MODEL, "injected_stall": "one response held after work and a failing test", "runs": results}
    (args.output / "results.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
