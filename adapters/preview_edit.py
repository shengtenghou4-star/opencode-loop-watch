"""Verify a normalized OpenCode edit in a disposable workspace copy."""

from contextlib import contextmanager, suppress
from http.client import HTTPConnection, HTTPException
from itertools import islice
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import subprocess
from tempfile import TemporaryDirectory, TemporaryFile
from threading import Event, Timer
import time
from urllib.parse import urlsplit

from .opencode_resume import workspace_path


class ProposalDeadline(Exception):
    pass


def draft_deadline(contract, *, now_ms=None):
    total = contract["deadlineMs"]
    now = round(time.time() * 1000) if now_ms is None else now_ms
    return total - min(contract.get("revisionReserveMs", 0), max(0, total - now) // 2)


@contextmanager
def open_local_completion(origin, data, deadline_ms):
    """Stop one in-flight local completion without stopping its OpenCode session."""
    def remaining():
        return deadline_ms / 1000 - time.time()

    if remaining() <= 0:
        raise ProposalDeadline
    address = urlsplit(origin)
    connection = HTTPConnection(address.hostname, address.port, timeout=remaining())
    expired = Event()
    timer = None
    try:
        connection.request("POST", "/v1/chat/completions", data, {"Content-Type": "application/json"})
        stream_socket = connection.sock

        def stop_read():
            expired.set()
            with suppress(OSError):
                stream_socket.shutdown(socket.SHUT_RDWR)

        timer = Timer(max(0, remaining()), stop_read)
        timer.daemon = True
        timer.start()
        with connection.getresponse() as response:
            if response.status != 200:
                raise OSError(f"Model returned HTTP {response.status}.")
            yield response
        if expired.is_set() or remaining() <= 0:
            raise ProposalDeadline
    except (HTTPException, OSError, ValueError) as error:
        if expired.is_set() or remaining() <= 0:
            raise ProposalDeadline from error
        raise
    finally:
        if timer:
            timer.cancel()
        connection.close()


def _copy_filter(directory, names):
    skipped = {name for name in names if name in {".git", "__pycache__"}}
    for name in names:
        entry = Path(directory) / name
        if name not in skipped and (entry.is_symlink() or getattr(entry, "is_junction", lambda: False)()):
            raise ValueError("The workspace copy requires regular files and directories.")
    return skipped


def _apply(target, old, new):
    raw = target.read_bytes()
    source = raw.decode("utf-8")
    needle = r"\r?\n".join(map(re.escape, old.replace("\r\n", "\n").split("\n")))
    matches = list(islice(re.finditer(needle, source), 2))
    if len(matches) != 1:
        raise ValueError("The draft must match one exact source range.")
    match = matches[0]
    newline = "\r\n" if "\r\n" in source else "\n"
    replacement = new.replace("\r\n", "\n").replace("\n", newline)
    target.write_bytes((source[:match.start()] + replacement + source[match.end():]).encode("utf-8"))
    return raw


def _rebase(argument, workspace, copy):
    comparable = os.path.normcase(argument)
    for prefix in {str(workspace), workspace.as_posix()}:
        normalized = os.path.normcase(prefix)
        separators = ("/", "\\") if os.name == "nt" else ("/",)
        if comparable == normalized or comparable.startswith(tuple(normalized + sep for sep in separators)):
            return str(copy) + argument[len(prefix):]
        if normalized in comparable:
            raise ValueError("Use {{workspace}} for embedded workspace paths in the verifier command.")
    return argument.replace("{{workspace}}", str(copy))


def _kill(proc):
    if os.name == "nt":
        root = os.environ.get("SystemRoot")
        if root:
            try:
                subprocess.run([str(Path(root) / "System32" / "taskkill.exe"), "/PID", str(proc.pid), "/T", "/F"],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=2)
            except (OSError, subprocess.TimeoutExpired):
                pass
        if proc.poll() is None:
            proc.kill()
    else:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    proc.wait()


def _feedback(stdout, stderr):
    try:
        result = json.loads(stdout)
        details = [result["hint"]] if isinstance(result.get("hint"), str) else []
        for failure in result.get("failures", []):
            if isinstance(failure.get("check"), str) and {"observed", "expected"} <= failure.keys():
                details.append(f"{failure['check']}: observed {json.dumps(failure['observed'])}; "
                               f"expected {json.dumps(failure['expected'])}.")
        if details:
            return "\n".join(details)[:2000]
    except (AttributeError, KeyError, TypeError, ValueError):
        pass
    return "\n".join((stderr or stdout).strip().splitlines()[-3:])[:1200]


def _verify(argv, cwd, env, deadline, cancelled):
    with TemporaryFile() as stdout, TemporaryFile() as stderr:
        proc = subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=stdout, stderr=stderr,
                                start_new_session=os.name != "nt")
        try:
            while proc.poll() is None:
                remaining = deadline - time.monotonic()
                if cancelled() or remaining <= 0:
                    return "inconclusive", "The isolated verifier exceeded its available time."
                try:
                    proc.wait(timeout=min(remaining, 0.1))
                except subprocess.TimeoutExpired:
                    continue
        finally:
            if proc.poll() is None:
                _kill(proc)
        if proc.returncode == 0:
            return "passed", ""
        stdout.seek(0)
        stderr.seek(max(0, stderr.seek(0, os.SEEK_END) - 4096))
        feedback = _feedback(stdout.read(4096).decode("utf-8", "replace"), stderr.read(4096).decode("utf-8", "replace"))
        return ("failed" if proc.returncode == 1 else "inconclusive"), feedback or f"Verifier exited with status {proc.returncode}."


def preview_edit(arguments, workspace, contract, *, env=None, cancelled=lambda: False):
    """Stage one exact edit, invoke the trusted verifier, and leave the workspace intact."""
    started = time.monotonic()
    workspace = workspace.resolve()
    path = workspace_path(workspace, arguments.get("path"))
    old, new = arguments.get("oldString"), arguments.get("newString")
    time_available = min(contract["timeoutMs"] / 1000, contract["deadlineMs"] / 1000 - time.time())
    deadline = started + time_available

    def result(verdict, feedback):
        return {"verdict": verdict, "feedback": feedback, "durationMs": round((time.monotonic() - started) * 1000)}

    if not path or path == "." or not isinstance(old, str) or not old or not isinstance(new, str):
        return result("failed", "Use one exact edit to an existing file inside the workspace.")
    if time_available <= 0 or cancelled():
        return result("inconclusive", "The preview deadline expired.")
    try:
        with TemporaryDirectory(prefix="loop-watch-preview-") as directory:
            copy = Path(directory) / "workspace"
            shutil.copytree(workspace, copy, ignore=_copy_filter, symlinks=True)
            original = _apply(copy / path, old, new)
            command = [_rebase(argument, workspace, copy) for argument in contract["argv"]]
            if cancelled() or time.monotonic() >= deadline:
                return result("inconclusive", "The preview deadline expired before verification.")
            verdict, feedback = _verify(command, copy, env, deadline, cancelled)
            if verdict == "passed":
                if cancelled() or time.monotonic() >= deadline:
                    return result("inconclusive", "The preview deadline expired before the edit could be forwarded.")
                if (workspace / path).read_bytes() != original:
                    return result("inconclusive", "The target changed while the draft was being verified.")
            return result(verdict, feedback)
    except ValueError as error:
        return result("failed", str(error))
    except OSError as error:
        return result("inconclusive", f"The isolated verifier could not run ({type(error).__name__}).")
