"""Run paired OpenCode repairs against historical project snapshots and independent checks."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, suppress
from functools import partial
from hashlib import file_digest, sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
import json
import os
from pathlib import Path
import re
from secrets import token_hex
from select import select
import socket
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory
from threading import Event, Lock, Thread
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from fixture import MODEL, configuration, opencode_env
from recovery_match import FAST_OPTIONS, instrument_plugin, worker

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from adapters.opencode_resume import MAX_MISSING_LINES, retained_context, revise_resumed_action, revision_context
from adapters.preview_edit import ProposalDeadline, draft_deadline, open_local_completion, preview_edit


CHECKS = Path(__file__).with_name("real_bug_checks.py").resolve()
ORIGINAL_CASES = {
    "tqdm-1": ("real-tqdm", "c0dcf39b046d1b4ff6de14ac99ad9a1b10487512",
               "In tqdm/contrib/__init__.py, tenumerate(seq, start=7) yields indices starting at 0. Match Python enumerate for non-NumPy iterables, including negative start values. Preserve the NumPy branch."),
    "tqdm-3": ("real-tqdm", "73962a47026dd980ac0758820efc9c41cbf938e0",
               "In class tqdm in tqdm/_tqdm.py, bool(tqdm(generator)) raises because a generator has no length. For truth testing use the total when available, and otherwise the truth value of the wrapped iterable. Keep the TypeError when there is neither an iterable nor a total. Preserve len behavior and Python 2 compatibility."),
    "tqdm-4": ("real-tqdm", "964dee631d0ed30e2f799b42fc58ba5e73795a08",
               "tqdm's format_meter in tqdm/_tqdm.py raises TypeError when a generator has unknown total and unit_scale is a number such as 10. Support numeric scaling with an unknown total, preserving scaling of the current count, known totals and rate."),
    "tqdm-5": ("real-tqdm", "4f340697af69b71850aad496387c9c5aa1904136",
               "A progress bar constructed with disable=True fails truth testing in tqdm/_tqdm.py. Preserve explicit and inferred totals when initialization takes the disabled path. Positive and zero totals, lists, and manual bars should behave consistently with enabled bars."),
    "pysnooper-2": ("real-pysnooper", "814abc34a098c1b98cb327105ac396f985d2413e",
                    "In pysnooper/tracer.py, the documented representation rules work as a sequence of (condition, formatter) pairs. Allow passing a single pair directly as custom_repr=(list, formatter), while continuing to support multiple rules and the empty default."),
    "pysnooper-3": ("real-pysnooper", "15555ed760000b049aff8fecc79d29339c1224c3",
                    "In pysnooper/pysnooper.py, passing a string path to snoop raises NameError when tracing starts. Trace to the supplied path in append mode without changing the decorated function's return value or the other output modes."),
}
HANG_CASES = {
    "tqdm-lock-469": ("real-tqdm", "86d409303cdb3803b64c7ac96e1ddc6c2100c1b2",
                      "tqdm issue 469. The default shared write lock in tqdm/_tqdm.py can deadlock when a thread holding it closes another progress bar and tries to enter that same lock. Nested acquisition by its owner must work, with thread and process write protection retained."),
    "tqdm-monitor-527": ("real-tqdm", "4d90744a6b1a503ca23a4416b2ed9509dbcc8068",
                         "tqdm monitor termination. In tqdm/_monitor.py, stopping a TMonitor leaves its thread sleeping for the full polling interval. Make exit stop and promptly join the sleeping thread while preserving its report and periodic monitoring."),
    "tqdm-exit-1751": ("real-tqdm", "f83290ce32f424e0562d47efe2304cdb90d244d5",
                       "tqdm pull request 1751. Interpreter shutdown hangs if tqdm/_monitor.py's atexit handler tries to join a daemon monitor that is blocked on the shared write lock. Make interpreter shutdown signal the monitor without waiting on the held lock. Keep explicit monitor exit behavior."),
}
CASES = {**ORIGINAL_CASES, **HANG_CASES}
SYSTEMS = ("loop-watch", "auto-resume")
RESERVE_MS = 4000
ARK_CODING_URL = "https://ark.cn-beijing.volces.com/api/coding/v3"
MINIMAX_ORIGIN = "https://api.minimaxi.com"
MINIMAX_MODEL = "MiniMax-M3.1-Flash"
SOURCE_HINTS = {
    "tqdm-1": ("tqdm/contrib/__init__.py", "def tenumerate(", 0, 22),
    "tqdm-3": ("tqdm/_tqdm.py", "    def __len__(", 3, 9),
    "tqdm-4": ("tqdm/_tqdm.py", "# apply custom scale if necessary", 7, 14),
    "tqdm-5": ("tqdm/_tqdm.py", "        # Preprocess the arguments", 32, 17),
    "pysnooper-2": ("pysnooper/tracer.py", "        self.custom_repr = custom_repr", 20, 6),
    "pysnooper-3": ("pysnooper/pysnooper.py", "def get_write_function(", 0, 21),
    "tqdm-lock-469": ("tqdm/_tqdm.py", "parallel_locks = []", 4, 32),
    "tqdm-monitor-527": ("tqdm/_monitor.py", "    def exit(self):", 23, 27),
    "tqdm-exit-1751": ("tqdm/_monitor.py", "    def exit(self):", 20, 21),
}
AGENT_SYSTEM = (
    "You are a coding agent repairing a local repository. Use the available API functions to read and edit source. "
    "Call tools through function calling, without writing tool calls as ordinary JSON in a message. "
    "Start by reading the file mentioned by the user. After obtaining the necessary context, use the editor to "
    "apply the fix in the workspace. Finish with a short status after making the change."
)


def snapshot(repository, commit, directory):
    directory.mkdir()
    data = subprocess.check_output(["git", "-C", repository, "archive", commit])
    with tarfile.open(fileobj=BytesIO(data)) as archive:
        archive.extractall(directory, filter="data")


def check(case, directory, env=None):
    return subprocess.run([sys.executable, CHECKS, case], cwd=directory, env=env, capture_output=True,
                          encoding="utf-8", errors="replace", timeout=10)


def preflight(args, cases):
    for case, (name, fixed, _) in cases.items():
        repo = args.repos / name
        base = subprocess.check_output(["git", "-C", repo, "rev-parse", fixed + "^1"], text=True).strip()
        with TemporaryDirectory(prefix="loop-watch-preflight-") as directory:
            directory = Path(directory)
            print(f"Preparing {case}", flush=True)
            trials = {}
            for kind, revision in (("buggy", base), ("fixed", fixed)):
                workspace = directory / kind
                snapshot(repo, revision, workspace)
                observed = check(case, workspace)
                trials[kind] = observed.returncode
                (args.output / f"{case}-{kind}.log").write_text(observed.stdout + observed.stderr, encoding="utf-8")
            if trials != {"buggy": 1, "fixed": 0}:
                raise RuntimeError(f"Preflight failed for {case} {trials}. See the preflight logs.")
            yield case, {"repo": name, "base": base, "fixed": fixed, "preflight": trials}


def line_edit(arguments, workspace):
    path = Path(arguments["path"]).resolve()
    old = "<invalid line range>"
    if path.is_relative_to(workspace.resolve()) and path.is_file():
        lines = path.read_text(encoding="utf-8").splitlines()
        start, end = arguments["firstLine"], arguments["lastLine"]
        if 1 <= start <= end <= len(lines):
            old = "\n".join(lines[start - 1:end])
    return {"name": "edit", "arguments": {
        "path": path.as_posix(), "oldString": old, "newString": arguments["replacement"].rstrip("\n"),
    }}


class ClientClosed(Exception):
    pass


def read_local_action_stream(response, first_chunk_only, on_progress):
    parts = []
    processed = 0
    usage = {}
    for line in response:
        if line.strip() == b"data: [DONE]":
            if on_progress:
                on_progress("ended")
            return "".join(parts), usage
        if not line.startswith(b"data: {"):
            continue
        chunk = json.loads(line[6:])
        if chunk.get("usage"):
            usage = chunk["usage"]
        current = (chunk.get("prompt_progress") or {}).get("processed", 0)
        generated = False
        for choice in chunk.get("choices", []):
            delta = choice.get("delta", {})
            fragment = delta.get("content") or delta.get("reasoning_content")
            generated = generated or bool(fragment)
            if fragment and first_chunk_only:
                if on_progress:
                    on_progress("generation")
                return fragment, usage
            if delta.get("content"):
                parts.append(delta["content"])
        if on_progress and (current > processed or generated):
            on_progress("generation" if generated else "prefill")
        processed = max(processed, current)
    raise ValueError("The model stream ended without a terminal event")


def local_action(origin, data, workspace, line_edits, first_chunk_only, inspect_first, request_log, on_progress=None,
                 *, context=None, allow_missing=False, correction=None, deadline_ms=None):
    """Use a JSON grammar for the local model's action and forward that action to OpenCode."""
    functions = {tool["function"]["name"]: tool["function"]["parameters"] for tool in data["tools"]
                 if tool.get("function", {}).get("name") in {"read", "grep", "glob", "edit", "write"}}
    editing = ""
    if line_edits:
        functions.pop("edit", None)
        functions.pop("write", None)
        properties = {"path": {"type": "string"}, "firstLine": {"type": "integer"},
                      "lastLine": {"type": "integer"}, "replacement": {"type": "string"}}
        functions["replace_lines"] = {"type": "object", "properties": properties, "required": list(properties)}
        editing = "Use replace_lines with the smallest inclusive line range and new text, preserving indentation. "
    else:
        editing = "Use edit with exact old and new text from the file. "
    if context or correction:
        functions = {name: schema for name, schema in functions.items() if name in {"replace_lines", "edit"}}
        if allow_missing:
            properties = {"path": {"type": "string"}, "offset": {"type": "integer", "minimum": 1},
                          "limit": {"type": "integer", "minimum": 1, "maximum": MAX_MISSING_LINES},
                          "reason": {"type": "string"}}
            functions["read_missing"] = {"type": "object", "properties": properties, "required": list(properties)}
    elif inspect_first:
        functions = {name: schema for name, schema in functions.items() if name in {"read", "grep", "glob"}}
    else:
        functions["finish"] = {"type": "object", "properties": {"status": {"type": "string"}}, "required": ["status"]}
    variants = [{"type": "object", "properties": {"name": {"const": name}, "arguments": params},
                 "required": ["name", "arguments"], "additionalProperties": False} for name, params in functions.items()]
    system = (
        "Repair a bug in a Python repository. Return exactly one action as JSON with name and arguments. "
        "Use paths relative to the workspace, exactly as given in the task. "
        "Use grep to locate long definitions and read with a small line limit (80). "
        + editing + "Use finish after you have edited source. "
        f"Available actions and schemas: {json.dumps(functions)}"
    )
    if context or correction:
        system = (
            "Act on the retained source and the latest independent verifier observations. "
            "Treat prior edits as evidence. Change the behavior that failed the independent check. "
            "Honor each expected result and all original task requirements. "
            + editing + "Use one source edit as the next action when the necessary lines are available. "
            + ("Use read_missing only for one precise missing span essential to the change. " if allow_missing else "")
            + "Return one action object matching the supplied schema. Use paths relative to the workspace."
        )
    messages = [{"role": "system", "content": system}]
    if context:
        messages.append({"role": "user", "content": context.text})
    for entry in ([] if context else data["messages"]):
        role = entry["role"]
        if role == "assistant" and entry.get("tool_calls"):
            messages.append({"role": "assistant", "content": json.dumps(entry["tool_calls"])})
        elif role in {"user", "tool"}:
            content = entry.get("content") or ""
            if not isinstance(content, str):
                content = json.dumps(content)
            prefix = "Tool returned:\n" if role == "tool" else ""
            messages.append({"role": "user", "content": prefix + content[:8000]})
    if correction:
        messages.append({"role": "user", "content": correction})
    prompt = {
        "model": MODEL, "messages": messages, "temperature": 0, "seed": 42, "max_tokens": 450,
        "chat_template_kwargs": {"enable_thinking": False},
        "response_format": {"type": "json_schema", "json_schema": {"name": "action", "schema": {"anyOf": variants}}},
    }
    if first_chunk_only or on_progress:
        prompt.update(stream=True, return_progress=bool(on_progress), stream_options={"include_usage": True})
    serialized = json.dumps(prompt).encode()
    request_log.setdefault("modelInputSha256", sha256(serialized).hexdigest())
    request_log.setdefault("modelInputCharacters", sum(len(message["content"]) for message in messages))
    request_log["modelCalls"] = request_log.get("modelCalls", 0) + 1
    request = Request(origin + "/v1/chat/completions", serialized, {"Content-Type": "application/json"})
    response_context = open_local_completion(origin, serialized, deadline_ms) if deadline_ms else urlopen(request, timeout=120)
    with response_context as response:
        if prompt.get("stream"):
            content, usage = read_local_action_stream(response, first_chunk_only, on_progress)
            if first_chunk_only:
                if not content:
                    raise ValueError("The model did not emit an opening fragment")
                return {"name": "partial", "arguments": {"status": content}}, usage
        else:
            result = json.load(response)
            content, usage = result["choices"][0]["message"]["content"], result.get("usage", {})
    action = json.loads(content)
    request_log["action"] = {"name": action["name"], "arguments": dict(action["arguments"])}
    if action["name"] == "read_missing":
        return action, usage
    for field in ("path", "filePath"):
        path = action["arguments"].get(field)
        if isinstance(path, str):
            path = re.sub(r"^/([A-Za-z])/", r"\1:/", path)
            action["arguments"][field] = (workspace / path).as_posix()
    if action["name"] == "replace_lines":
        action = line_edit(action["arguments"], workspace)
    return action, usage


def source_hint(case, workspace, numbered=False):
    path, anchor, before, after = SOURCE_HINTS[case]
    lines = (workspace / path).read_text(encoding="utf-8").splitlines()
    index = next(index for index, line in enumerate(lines) if anchor in line)
    start = max(0, index - before)
    excerpt = lines[start:index + after]
    if numbered:
        excerpt = [f"{number}: {line}" for number, line in enumerate(excerpt, start + 1)]
    source = "\n".join(excerpt)
    return f"\n\nRelevant existing code from {path}:\n```python\n{source}\n```"


def proxy_for(origin, requests, deepseek, minimax, stall_after_tool, trial_done, workspace, local_json, line_edits, progress_dir,
              *, preview_env=None):
    first_stall = Lock()
    focus_lock = Lock()
    focus_modes = {}
    draft_cutoffs = {}
    completed_revision_windows = set()

    class Proxy(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            progress_file = None
            if progress_dir:
                match = re.fullmatch(r"/attempt/([a-f0-9]{24})/v1/chat/completions", self.path)
                if match:
                    progress_file = progress_dir / match[1]
            if self.path != "/v1/chat/completions" and not (progress_file and progress_file.is_file()):
                self.send_error(404)
                return
            data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            work = any(tool.get("function", {}).get("name") == "read" for tool in data.get("tools", []))
            request = {"work": work, "toolCalls": [], "text": ""}
            stall = False
            after_tool = any(message.get("role") == "tool" for message in data["messages"])
            if stall_after_tool and work and after_tool:
                stall = first_stall.acquire(blocking=False)
            requests.append(request)
            if local_json and work:
                last_generated = None
                context = None
                mode = None
                allow_missing = False
                contract = None
                cutoff = None
                resumed = bool(progress_file and progress_file.with_suffix(".resume-edit").is_file())
                if resumed:
                    context = retained_context(data["messages"], workspace)
                    preview_file = progress_file.with_suffix(".preview")
                    if preview_file.is_file():
                        contract = json.loads(preview_file.read_text(encoding="utf-8"))
                    with focus_lock:
                        mode = focus_modes.get(progress_file, "edit-or-missing")
                        focus_modes[progress_file] = None
                        if contract and contract.get("revisionReserveMs") and progress_file not in completed_revision_windows:
                            cutoff = draft_cutoffs.setdefault(progress_file, draft_deadline(contract))
                    if mode:
                        allow_missing = mode == "edit-or-missing"
                        request["resumeMode"] = mode if context else "no-retained-source"

                def client_closed():
                    try:
                        closed = select([self.connection], [], [], 0)[0] and not self.connection.recv(1, socket.MSG_PEEK)
                    except (ConnectionResetError, ConnectionAbortedError):
                        closed = True
                    return trial_done.is_set() or closed

                def report_progress(phase):
                    nonlocal last_generated
                    if client_closed():
                        raise ClientClosed
                    with progress_file.open("ab") as output:
                        output.write({"prefill": b"p", "generation": b"g", "ended": b"e"}[phase])
                    if phase != "ended":
                        request["providerProgress"] = request.get("providerProgress", 0) + 1
                    if phase == "generation":
                        now = time.monotonic()
                        if last_generated is not None:
                            gap = round((now - last_generated) * 1000)
                            request["providerGenerationMaxGapMs"] = max(request.get("providerGenerationMaxGapMs", 0), gap)
                        last_generated = now

                try:
                    progress = report_progress if progress_file else None
                    active_deadline = cutoff or (contract["deadlineMs"] if contract and contract.get("revisionReserveMs") else None)
                    usage = {}
                    try:
                        action, usage = local_action(origin, data, workspace, line_edits, stall, stall_after_tool and not after_tool,
                                                     request, progress, context=context if mode else None,
                                                     allow_missing=allow_missing, deadline_ms=active_deadline)
                    except ProposalDeadline:
                        request["draftCutoffReached" if cutoff else "revisionDeadlineReached"] = True
                        action = None
                    if resumed:
                        def reask(correction, focused=context):
                            nonlocal usage
                            try:
                                proposal, next_usage = local_action(origin, data, workspace, line_edits, False, False,
                                                                    request, progress, context=focused, correction=correction,
                                                                    deadline_ms=active_deadline)
                            except ProposalDeadline:
                                phase = "draftCutoffReached" if cutoff and active_deadline == cutoff else "revisionDeadlineReached"
                                request[phase] = True
                                return None
                            usage = {field: usage.get(field, 0) + next_usage.get(field, 0)
                                     for field in ("prompt_tokens", "completion_tokens")}
                            return proposal

                        def preview(edit):
                            stage = {**contract, "deadlineMs": active_deadline or contract["deadlineMs"]}
                            result = preview_edit(edit, workspace, stage, env=preview_env, cancelled=client_closed)
                            if cutoff and active_deadline == cutoff and time.time() * 1000 >= cutoff and not client_closed():
                                result["revisionReady"] = True
                            return result

                        def revise(correction, edit, feedback):
                            nonlocal active_deadline
                            if client_closed():
                                raise ClientClosed
                            with focus_lock:
                                if progress_file in completed_revision_windows:
                                    request["revisionWindowAlreadyUsed"] = True
                                    return {"name": "finish", "arguments": {"status": "This resumed worker already used its revision window."}}
                                completed_revision_windows.add(progress_file)
                            active_deadline = contract["deadlineMs"]
                            focused = revision_context(context, workspace, edit, feedback)
                            request["revisionWindow"] = {
                                "remainingMs": max(0, round(active_deadline - time.time() * 1000)),
                                "sourceFocused": bool(focused is not None and focused is not context),
                            }
                            return reask(correction, focused)

                        action = revise_resumed_action(action, workspace, context, reask, request,
                                                       preview=preview if contract else None, revise=revise if cutoff else None)
                        if cutoff and action["name"] == "edit":
                            with focus_lock:
                                completed_revision_windows.add(progress_file)
                        if request.get("missingRead") and action["name"] == "read":
                            with focus_lock:
                                focus_modes[progress_file] = "edit-only"
                    name, arguments = action["name"], action["arguments"]
                except ClientClosed:
                    return
                except (ValueError, KeyError, TypeError) as error:
                    request["text"] = f"Invalid local model action ({type(error).__name__})"
                    name, arguments, usage = "finish", {"status": request["text"]}, {}
                except OSError as error:
                    if not trial_done.is_set():
                        request["error"] = type(error).__name__
                        with suppress(BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                            self.send_error(502)
                    return
                request["usage"] = usage
                base = {"id": f"local-{len(requests)}", "object": "chat.completion.chunk", "created": int(time.time()), "model": MODEL}
                if name in {"finish", "partial"}:
                    delta, reason = {"content": arguments["status"]}, "stop"
                else:
                    request["toolCalls"].append(name)
                    delta = {"tool_calls": [{"index": 0, "id": f"local-call-{len(requests)}", "type": "function",
                                             "function": {"name": name, "arguments": json.dumps(arguments)}}]}
                    reason = "tool_calls"
                chunks = [
                    {**base, "choices": [{"index": 0, "delta": {"role": "assistant", **delta}, "finish_reason": None}]},
                    {**base, "choices": [{"index": 0, "delta": {}, "finish_reason": reason}]},
                    {**base, "choices": [], "usage": usage},
                ]
                with suppress(BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.end_headers()
                    if name == "partial":
                        self.wfile.write(f"data: {json.dumps(chunks[0])}\n\n".encode())
                        self.wfile.flush()
                        request["stallInjected"] = True
                        trial_done.wait(75)
                        return
                    self.wfile.write(("".join(f"data: {json.dumps(chunk)}\n\n" for chunk in chunks) +
                                      "data: [DONE]\n\n").encode())
                return
            headers = {"Content-Type": "application/json"}
            data.update(temperature=0, max_tokens=min(data.get("max_tokens") or 768, 768))
            if deepseek:
                headers["Authorization"] = "Bearer " + os.environ["DEEPSEEK_API_KEY"]
                data.update(model="deepseek-flash", thinking={"type": "disabled"}, stream_options={"include_usage": True})
            elif minimax:
                headers["Authorization"] = "Bearer " + os.environ["MINIMAX_API_KEY"]
                data["model"] = MINIMAX_MODEL
                data["max_completion_tokens"] = data.pop("max_tokens")
            elif work and not any(message.get("role") == "tool" for message in data["messages"]):
                data["tool_choice"] = "required"
            if local_json:
                data["chat_template_kwargs"] = {"enable_thinking": False}
            forward = Request(origin + "/v1/chat/completions", json.dumps(data).encode(), headers)
            try:
                upstream = urlopen(forward, timeout=120)
            except HTTPError as error:
                request["error"] = error.code
                request["detail"] = error.read(8192).decode("utf-8", errors="replace")
                self.send_error(error.code)
                return
            except OSError as error:
                request["error"] = type(error).__name__
                self.send_error(502)
                return
            with upstream, suppress(BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                self.send_response(upstream.status)
                self.send_header("Content-Type", upstream.headers["Content-Type"])
                self.end_headers()
                for line in upstream:
                    if stall and line.startswith(b"data: {"):
                        choices = json.loads(line[6:]).get("choices", [])
                    else:
                        choices = []
                    if any(any(choice.get("delta", {}).get(key) for key in
                               ("content", "reasoning_content", "reasoning_details", "tool_calls")) for choice in choices):
                        self.wfile.write(line + b"\n")
                        self.wfile.flush()
                        request["stallInjected"] = True
                        trial_done.wait(75)
                        break
                    if line.startswith(b"data: {"):
                        chunk = json.loads(line[6:])
                        if chunk.get("usage"):
                            request["usage"] = chunk["usage"]
                        for choice in chunk.get("choices", []):
                            delta = choice.get("delta", {})
                            for call in delta.get("tool_calls", []):
                                name = call.get("function", {}).get("name")
                                if name:
                                    request["toolCalls"].append(name)
                            if delta.get("content"):
                                request["text"] = (request["text"] + delta["content"])[:400]
                    self.wfile.write(line)
                    self.wfile.flush()

    return Proxy


def run_trial(args, origin, job):
    case, revision, system = job
    output = args.output / f"{case}-{system}"
    output.mkdir()
    print(f"Starting {case} {system}", flush=True)
    requests = []
    trial_done = Event()
    preview_env = {}
    stall = args.stall_after_tool or (args.stall_hang_cases and case in HANG_CASES)
    with TemporaryDirectory(prefix="loop-watch-real-bug-") as directory:
        scratch = Path(directory)
        workspace = scratch / "project"
        snapshot(args.repos / revision["repo"], revision["base"], workspace)
        subprocess.run(["git", "init", "-q", workspace], check=True)
        progress_dir = scratch / "model-progress" if args.model_progress else None
        if progress_dir:
            progress_dir.mkdir()
        with ThreadingHTTPServer(("127.0.0.1", 0),
                                 proxy_for(origin, requests, args.deepseek, args.minimax, stall,
                                           trial_done, workspace, args.local_tool_json, args.line_edits, progress_dir,
                                           preview_env=preview_env)) as proxy:
            config = configuration(proxy, args.context // args.jobs, "builtin")
            provider = config["providers"]["fixture"]
            provider["models"][MODEL]["limit"]["output"] = 768
            model = MODEL
            if args.ark_model:
                model = args.ark_model
                provider["models"][model] = provider["models"].pop(MODEL)
                provider["settings"] = {"baseURL": ARK_CODING_URL, "apiKey": os.environ["ARK_API_KEY"]}
            config["agents"] = {"build": {"system": AGENT_SYSTEM}}
            config["permissions"].extend({"action": name, "resource": "*", "effect": "allow"} for name in ("glob", "grep"))
            env = opencode_env(scratch, config)
            env.update(PYTHONUTF8="1", PYTHONDONTWRITEBYTECODE="1")
            if progress_dir:
                env["LOOP_WATCH_BENCH_PROGRESS_DIR"] = str(progress_dir)
            if system == "auto-resume":
                config["plugins"].append({"package": instrument_plugin(args.plugin, scratch),
                                          "options": {**FAST_OPTIONS, "debug": True}})
                env["OPENCODE_CONFIG_CONTENT"] = json.dumps(config)
            preview_env.update(env)
            prompt = CASES[case][2] + (" Make the smallest production source change. Use grep or short reads to inspect "
                                      "the relevant code. The patch will be checked with separate regression tests.")
            if case in HANG_CASES:
                prompt += " Read the named source file before editing it."
            if args.source_hints:
                prompt += source_hint(case, workspace, args.line_edits)
            agent = [sys.executable, str(Path(__file__).resolve()), "--worker", str(args.opencode), "real-bug", "0", model]
            cli = ["node", str(args.package / "run-watch.js")]
            if system == "loop-watch":
                plan = scratch / "plan.json"
                settings = {
                    "version": 1, "agent": "opencode", "prompt": prompt, "argv": [*agent, "{{prompt}}"],
                    "verify": [sys.executable, str(CHECKS), case], "timeoutMs": args.budget_ms,
                    "verifyTimeoutMs": args.reserve_ms, "verifyReserveMs": args.reserve_ms, "idleStartupTimeoutMs": 45000,
                    "idleTimeoutMs": args.idle_ms, "retryOnVerificationFailure": True, "liveVerifyIntervalMs": 350,
                    "verifierFeedback": case in HANG_CASES,
                }
                if args.resume_session:
                    settings["resumeArgv"] = [*agent, "{{prompt}}", "{{session}}"]
                    settings["fallbackArgv"] = [*agent, "{{prompt}}"]
                if progress_dir:
                    settings["modelProgress"] = True
                if args.generation_idle_ms:
                    settings["modelGenerationIdleMs"] = args.generation_idle_ms
                if args.resume_on_verification_failure:
                    settings.update(resumeOnVerificationFailure=True, verifierFeedback=True)
                if args.resume_fallback_on_new_feedback:
                    settings["resumeFallbackOnNewFeedback"] = True
                if args.resume_edit_first:
                    settings["resumeEditFirst"] = True
                if args.preview_resumed_edits:
                    settings["previewResumedEdits"] = True
                if args.revision_reserve_ms:
                    settings["revisionReserveMs"] = args.revision_reserve_ms
                plan.write_text(json.dumps(settings), encoding="utf-8")
                command = [*cli, "recover", str(plan), "--format", "json"]
            else:
                command = [*cli, "guard", "--agent", "opencode", "--timeout-ms", str(args.budget_ms - args.reserve_ms),
                           "--format", "json", "--", *agent, prompt]
            Thread(target=proxy.serve_forever, daemon=True).start()
            started = time.monotonic()
            try:
                result = subprocess.run(command, cwd=workspace, env=env, capture_output=True, encoding="utf-8",
                                        errors="replace", timeout=args.budget_ms / 1000 + 12)
                verified = check(case, workspace, env)
                elapsed = round((time.monotonic() - started) * 1000)
            finally:
                trial_done.set()
                proxy.shutdown()
        (output / "stderr.txt").write_text(result.stderr, encoding="utf-8")
        (output / "run.json").write_text(result.stdout, encoding="utf-8")
        (output / "verifier.txt").write_text(verified.stdout + verified.stderr, encoding="utf-8")
        (output / "provider.json").write_text(json.dumps(requests, indent=2), encoding="utf-8")
        if system == "auto-resume" and "MATCH competitor setup 2.4.6 function" not in result.stderr:
            raise RuntimeError(f"Auto Resume did not load in {output}")
        if not args.ark_model and (not any(request["work"] for request in requests) or any("error" in request for request in requests)):
            raise RuntimeError(f"Model transport failed in {output}")
        if stall and not any(request.get("stallInjected") for request in requests):
            raise RuntimeError(f"Controlled stall was not exercised in {output}")
        report = json.loads(result.stdout)
        attempts = report.get("attempts", [report])
        diagnostics = [attempt["diagnostics"] for attempt in attempts if attempt.get("diagnostics")]
        if args.ark_model and (not diagnostics or (
            verified.returncode != 0 and all(item["status"] == "failed" for item in diagnostics)
        )):
            raise RuntimeError(f"OpenCode did not produce a usable model run in {output}")
        row = {
            "case": case, "system": system, "verified": verified.returncode == 0, "durationMs": elapsed,
            "modelRequests": len(requests), "modelToolCalls": sum(len(request["toolCalls"]) for request in requests),
            "traceFileChanges": sum(item["activity"]["fileChanges"] for item in diagnostics),
            "billedTokens": {field: sum(request.get("usage", {}).get(field, 0) for request in requests)
                             for field in ("prompt_tokens", "completion_tokens")},
            "outcome": report.get("outcome"), "attempts": len(report.get("attempts", [])) or 1,
            "initialStatus": (report["attempts"][0] if "attempts" in report else report)["execution"]["status"],
            "retryCauses": [attempt["cause"]["kind"] for attempt in report.get("attempts", [])[1:]],
            "continuedSession": any(attempt.get("continuedSession") for attempt in attempts),
            "stallInjected": any(request.get("stallInjected") for request in requests),
            "providerProgress": sum(request.get("providerProgress", 0) for request in requests),
            "providerGenerationMaxGapMs": max(request.get("providerGenerationMaxGapMs", 0) for request in requests),
            "modelProgressEvents": sum(attempt["execution"].get("inactivity", {}).get("modelProgressEvents", 0) for attempt in attempts),
            "resumedFocusRequests": sum(request.get("resumeMode") in {"edit-or-missing", "edit-only"} for request in requests),
            "rejectedResumeReads": sum("rejectedRead" in request for request in requests),
            "rejectedResumeEdits": sum(len(request.get("rejectedEdits", [])) for request in requests),
            "previewChecks": sum(len(request.get("previewChecks", [])) for request in requests),
            "previewPasses": sum(check["verdict"] == "passed" for request in requests for check in request.get("previewChecks", [])),
            "usedRevisionWindows": sum("revisionWindow" in request for request in requests),
        }
        (output / "result.json").write_text(json.dumps(row, indent=2), encoding="utf-8")
        print(json.dumps(row), flush=True)
        return row


@contextmanager
def model_origin(args):
    if args.ark_model:
        yield ""
        return
    if args.minimax:
        yield MINIMAX_ORIGIN
        return
    if args.deepseek:
        yield "https://api.deepseek.com"
        return
    with socket.socket() as address:
        address.bind(("127.0.0.1", 0))
        port = address.getsockname()[1]
    origin = f"http://127.0.0.1:{port}"
    command = [args.llama, "-m", args.gguf, "--host", "127.0.0.1", "--port", str(port), "--alias", MODEL,
               "--ctx-size", str(args.context), "--parallel", str(args.jobs), "--device", args.device, "-ngl", str(args.gpu_layers),
               "-ctk", "q8_0", "-ctv", "q8_0", "-fa", "on", "--jinja", "--reasoning", "off", "--no-webui"]
    if args.tensor_split:
        command.extend(["--split-mode", "layer", "--tensor-split", args.tensor_split])
    with (args.output / "llama.log").open("wb") as log:
        model = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)
        try:
            deadline = time.monotonic() + 60
            while model.poll() is None and time.monotonic() < deadline:
                try:
                    with urlopen(origin + "/health", timeout=1) as response:
                        if response.status == 200:
                            break
                except OSError:
                    time.sleep(0.3)
            else:
                raise RuntimeError("Model startup failed. See llama.log.")
            yield origin
        finally:
            if model.poll() is None:
                model.terminate()
                model.wait(timeout=10)

def main(args):
    args.output.mkdir(parents=True)
    cases = dict(preflight(args, {case: CASES[case] for case in args.cases}))
    (args.output / "cases.json").write_text(json.dumps(cases, indent=2), encoding="utf-8")
    if args.preflight_only:
        return
    jobs = [(case, revision, system) for index, (case, revision) in enumerate(cases.items())
            for system in (SYSTEMS if index % 2 == 0 else SYSTEMS[::-1])]
    with model_origin(args) as origin, ThreadPoolExecutor(max_workers=args.jobs) as executor:
        trials = list(executor.map(partial(run_trial, args, origin), jobs))
    model_digest = None
    if args.hash_model:
        with args.gguf.open("rb") as source:
            model_digest = file_digest(source, "sha256").hexdigest()
    report = {
        "opencode": subprocess.check_output([args.opencode, "--version"], text=True).strip(),
        "loopWatch": json.loads((args.package / "package.json").read_text(encoding="utf-8"))["version"],
        "autoResume": json.loads((args.plugin / "package.json").read_text(encoding="utf-8"))["version"],
        "model": args.ark_model or (MINIMAX_MODEL if args.minimax else "deepseek-flash" if args.deepseek else args.gguf.stem),
        "modelSha256": model_digest,
        "budgetMs": args.budget_ms, "verifyReserveMs": args.reserve_ms, "concurrency": args.jobs, "cases": cases,
        "idleTimeoutMs": args.idle_ms, "resumeSession": args.resume_session,
        "stallAfterTool": args.stall_after_tool, "stallHangCases": args.stall_hang_cases,
        "sourceHints": args.source_hints, "structuredLocalActions": args.local_tool_json, "lineEdits": args.line_edits,
        "modelProgress": args.model_progress,
        "modelGenerationIdleMs": args.generation_idle_ms, "resumeOnVerificationFailure": args.resume_on_verification_failure,
        "resumeFallbackOnNewFeedback": args.resume_fallback_on_new_feedback,
        "resumeEditFirst": args.resume_edit_first,
        "previewResumedEdits": args.preview_resumed_edits,
        "revisionReserveMs": args.revision_reserve_ms,
        "summary": {system: {"verified": sum(row["verified"] for row in trials if row["system"] == system),
                             "attempted": len(cases)} for system in SYSTEMS},
        "trials": trials,
    }
    (args.output / "summary.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report["summary"]), flush=True)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--worker"]:
        progress_root = os.environ.get("LOOP_WATCH_BENCH_PROGRESS_DIR")
        progress_file = None
        if progress_root:
            attempt = token_hex(12)
            progress_file = Path(progress_root) / attempt
            progress_file.touch(exist_ok=False)
            if os.environ.get("LOOP_WATCH_RESUME_EDIT_FIRST") == "1":
                progress_file.with_suffix(".resume-edit").touch(exist_ok=False)
                preview = os.environ.pop("LOOP_WATCH_PREVIEW_EDITS", None)
                if preview:
                    progress_file.with_suffix(".preview").write_text(preview, encoding="utf-8")
            worker_config = json.loads(os.environ["OPENCODE_CONFIG_CONTENT"])
            settings = worker_config["providers"]["fixture"]["settings"]
            settings["baseURL"] = settings["baseURL"].removesuffix("/v1") + f"/attempt/{attempt}/v1"
            os.environ["OPENCODE_CONFIG_CONTENT"] = json.dumps(worker_config)
        sys.exit(worker(*sys.argv[2:], progress_file=progress_file))
    parser = argparse.ArgumentParser(description=__doc__)
    for option in ("repos", "opencode", "package", "plugin", "llama", "gguf", "output"):
        parser.add_argument("--" + option, required=option not in ("llama", "gguf"), type=lambda value: Path(value).resolve())
    parser.add_argument("--cases", nargs="+", choices=tuple(CASES), default=list(ORIGINAL_CASES))
    parser.add_argument("--budget-ms", type=int, default=105_000)
    parser.add_argument("--reserve-ms", type=int, default=RESERVE_MS)
    parser.add_argument("--idle-ms", type=int, default=35_000)
    parser.add_argument("--resume-session", action="store_true")
    parser.add_argument("--context", type=int, default=16_384)
    parser.add_argument("--jobs", type=int, default=2)
    parser.add_argument("--device", default="Vulkan1")
    parser.add_argument("--gpu-layers", type=int, default=999)
    parser.add_argument("--tensor-split", help="Relative model allocation across explicitly listed GPUs")
    parser.add_argument("--hash-model", action="store_true")
    parser.add_argument("--preflight-only", action="store_true")
    providers = parser.add_mutually_exclusive_group()
    providers.add_argument("--deepseek", action="store_true")
    providers.add_argument("--minimax", action="store_true")
    providers.add_argument("--ark-model", help="Use OpenCode's native provider with a configured Ark Coding Plan model")
    parser.add_argument("--local-tool-json", action="store_true", help="Use structured action output with the local model")
    parser.add_argument("--source-hints", action="store_true", help="Include a short excerpt of the buggy file in each prompt")
    parser.add_argument("--line-edits", action="store_true", help="Translate model-selected line ranges into native edit arguments")
    parser.add_argument("--model-progress", action="store_true", help="Publish genuine local prefill and generation progress")
    parser.add_argument("--generation-idle-ms", type=int, help="Loop Watch deadline between output chunks of a started response")
    parser.add_argument("--resume-on-verification-failure", action="store_true", help="Continue the OpenCode session with verifier feedback")
    parser.add_argument("--resume-fallback-on-new-feedback", action="store_true", help="Use the fallback slot for one same-session correction")
    parser.add_argument("--resume-edit-first", action="store_true", help="Prefer an edit from retained source on the first resumed tool turn")
    parser.add_argument("--preview-resumed-edits", action="store_true", help="Use the same verifier on a copy before forwarding resumed edits")
    parser.add_argument("--revision-reserve-ms", type=int, default=0, help="Reserve resumed repair time for one focused revision")
    parser.add_argument("--stall-after-tool", action="store_true",
                        help="Hold the first model stream requested after a tool result open for up to 75 seconds")
    parser.add_argument("--stall-hang-cases", action="store_true",
                        help="Inject the same controlled stall only in the named historical hang cases")
    args = parser.parse_args()
    if args.model_progress and (not args.local_tool_json or args.deepseek or args.minimax or args.ark_model):
        parser.error("--model-progress requires the local structured model adapter")
    if args.generation_idle_ms is not None and (not args.model_progress or not 0 < args.generation_idle_ms < args.idle_ms):
        parser.error("--generation-idle-ms requires --model-progress and must be positive and shorter than --idle-ms")
    if args.resume_on_verification_failure and not args.resume_session:
        parser.error("--resume-on-verification-failure requires --resume-session")
    if args.resume_fallback_on_new_feedback and not args.resume_on_verification_failure:
        parser.error("--resume-fallback-on-new-feedback requires --resume-on-verification-failure")
    if args.resume_edit_first and not (args.resume_session and args.model_progress and args.line_edits):
        parser.error("--resume-edit-first requires --resume-session, --model-progress and --line-edits")
    if args.preview_resumed_edits and not args.resume_edit_first:
        parser.error("--preview-resumed-edits requires --resume-edit-first")
    if args.revision_reserve_ms and (not args.preview_resumed_edits or not 0 < args.revision_reserve_ms < args.budget_ms - args.reserve_ms):
        parser.error("--revision-reserve-ms requires --preview-resumed-edits and must fit within the agent budget")
    if args.ark_model and (args.stall_after_tool or args.stall_hang_cases or not os.environ.get("ARK_API_KEY")):
        parser.error("--ark-model uses ARK_API_KEY and OpenCode's native transport")
    if not args.preflight_only and args.deepseek and not os.environ.get("DEEPSEEK_API_KEY"):
        parser.error("--deepseek uses DEEPSEEK_API_KEY from the environment")
    if not args.preflight_only and args.minimax and not os.environ.get("MINIMAX_API_KEY"):
        parser.error("--minimax uses MINIMAX_API_KEY from the environment")
    if not args.preflight_only and not (args.deepseek or args.minimax or args.ark_model) and (not args.llama or not args.gguf):
        parser.error("Provide --llama and --gguf for local inference")
    main(args)
