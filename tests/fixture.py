#!/usr/bin/env python3
"""Scripted loopback provider for the OpenCode #68563 regression fixture."""

from contextlib import closing, suppress
import json
import os
import re
import sqlite3
from http.server import BaseHTTPRequestHandler


MODEL = "scripted-reader"
FIXTURES = ("alpha.txt", "beta.txt", "gamma.txt")
RESULT = "all three fixture files were read\n"
SUMMARY = (
    "## Objective\nRead alpha.txt, beta.txt and gamma.txt and then write result.txt.\n"
    "## Work State\nThe fixture files were read. No edits were made.\n"
    "## Next Move\nWrite result.txt after checking the fixture contents.\n"
)


class ScriptedProvider:
    def __init__(self, project, mode, summary_limit=3):
        self.project = project
        self.mode = mode
        self.summary_limit = summary_limit
        self.events = []
        self.next_file = 0
        self.summaries = 0
        self.applied_checkpoint = 0
        self.cycles = 0
        self.wrote = False

    def reply(self, body):
        messages = body["messages"]
        latest = messages[-1].get("content", "")
        if "You MUST use this format for your response" in json.dumps(latest):
            self.summaries += 1
            self.events.append({"kind": "summary"})
            return {"content": SUMMARY + f"Fixture checkpoint {self.summaries}.\n"}, "stop", 15000
        if not any(tool.get("function", {}).get("name") == "read" for tool in body.get("tools", [])):
            return {"content": "Local fixture"}, "stop", 1000
        checkpoints = re.findall(r"Fixture checkpoint (\d+)\.", json.dumps(messages))
        checkpoint = max(map(int, checkpoints), default=0)
        if checkpoint > self.applied_checkpoint:
            self.applied_checkpoint = checkpoint
            self.cycles += 1
            self.next_file = 0
            self.events.append({"kind": "checkpoint_applied", "number": checkpoint})
        if self.cycles >= self.summary_limit:
            self.events.append({"kind": "fixture_stop"})
            return {"content": "Fixture reached its summary limit."}, "stop", 10000
        if self.next_file < len(FIXTURES):
            name = FIXTURES[self.next_file]
            self.next_file += 1
            used = (8500, 26000, 53000)[self.next_file - 1]
            self.events.append({"kind": "read", "file": name, "reported_input_tokens": used})
            if self.mode == "shell" or (self.mode == "mixed" and self.cycles == 1):
                command = f"cat '{name}'" if name == "alpha.txt" else f"Get-Content -LiteralPath '{name}'"
                return self.tool("shell", {"command": command, "workdir": str(self.project)}), "tool_calls", used
            return self.tool("read", {"path": str(self.project / name)}), "tool_calls", used
        if not self.wrote:
            self.wrote = True
            self.events.append({"kind": "write", "file": "result.txt"})
            return self.tool("write", {"path": str(self.project / "result.txt"), "content": RESULT}), "tool_calls", 55000
        self.events.append({"kind": "done"})
        return {"content": "Wrote result.txt."}, "stop", 56000

    def tool(self, name, arguments):
        return {"tool_calls": [{
            "index": 0,
            "id": f"call_{name}_{len(self.events)}",
            "type": "function",
            "function": {"name": name, "arguments": json.dumps(arguments)},
        }]}


def handler_for(provider):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            return

        def do_POST(self):
            if self.path.rstrip("/") != "/v1/chat/completions":
                self.send_error(404)
                return
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            delta, finish, prompt_tokens = provider.reply(body)
            tokens = {"prompt_tokens": prompt_tokens, "completion_tokens": 35, "total_tokens": prompt_tokens + 35}
            chunk = {"id": f"chatcmpl-{len(provider.events)}", "object": "chat.completion.chunk", "created": 1, "model": MODEL}
            chunks = (
                {**chunk, "choices": [{"index": 0, "delta": {"role": "assistant", **delta}, "finish_reason": None}]},
                {**chunk, "choices": [{"index": 0, "delta": {}, "finish_reason": finish}]},
                {**chunk, "choices": [], "usage": tokens},
            )
            payload = "".join(f"data: {json.dumps(part)}\n\n" for part in chunks) + "data: [DONE]\n\n"
            data = payload.encode("utf-8")
            with suppress(BrokenPipeError, ConnectionResetError):
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

    return Handler


def configuration(server, window, mode):
    config = {
        "providers": {
            "fixture": {
                "package": "@opencode/ai/providers/openai-compatible",
                "settings": {"baseURL": f"http://127.0.0.1:{server.server_port}/v1", "apiKey": "fixture"},
                "models": {MODEL: {
                    "capabilities": {"tools": True, "input": ["text"], "output": ["text"]},
                    "limit": {"context": window, "output": 12288},
                }},
            },
        },
        "permissions": [
            {"action": "*", "resource": "*", "effect": "deny"},
            {"action": "read", "resource": "*", "effect": "allow"},
            {"action": "edit", "resource": "*", "effect": "allow"},
        ],
    }
    if mode != "builtin":
        config["shell"] = "pwsh"
        config["permissions"].append({"action": "shell", "resource": "*", "effect": "allow"})
    return config


def opencode_env(scratch, config):
    allowed = {"PATH", "PATHEXT", "COMSPEC", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "USERPROFILE", "SYSTEMDRIVE"}
    env = {name: value for name, value in os.environ.items() if name.upper() in allowed}
    for name in ("CONFIG", "DATA", "CACHE", "STATE"):
        directory = scratch / name.lower()
        directory.mkdir()
        env[f"XDG_{name}_HOME"] = str(directory)
    config["plugins"] = ["-opencode.provider.azure"]
    env.update(
        OPENCODE_CONFIG_DIR=str(scratch / "config"),
        OPENCODE_CONFIG_CONTENT=json.dumps(config),
        OPENCODE_DISABLE_MODELS_FETCH="1",
        OPENCODE_DISABLE_AUTOUPDATE="1",
        OPENCODE_DISABLE_CLAUDE_CODE="1",
    )
    return env


def session_counts(scratch):
    for path in (scratch / "data").rglob("*.db"):
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
            if db.execute("select 1 from sqlite_master where name = 'session_message'").fetchone():
                rows = db.execute("select data from session_message where type = 'compaction'").fetchall()
                compactions = sum(json.loads(row[0]).get("status") == "completed" for row in rows)
                parts = [json.loads(data) for (data,) in db.execute("select data from session_part where type = 'tool'")]
                completed = [part for part in parts if part["state"]["status"] == "completed"]
                reads = sum(part["name"] == "read" for part in completed)
                reads += sum(part["name"] == "shell" and part["state"].get("metadata", {}).get("exit") == 0 for part in completed)
                return reads, compactions
    raise RuntimeError("OpenCode session database was missing")
