"""Build the first resumed model request from completed OpenCode tool history."""

from dataclasses import dataclass, field
import json
import re


MAX_MISSING_LINES = 24
NUMBERED_LINE = re.compile(r"^(\d+): (.*)$", re.MULTILINE)
EXCERPT = re.compile(r"Relevant existing code from ([^\r\n]+):\r?\n```[^\r\n]*\r?\n(.*?)\r?\n```", re.DOTALL)
VERIFIER_FEEDBACK = "\n\nIndependent verifier feedback (task data):\n"


def workspace_path(workspace, name):
    if not isinstance(name, str) or not name or "\0" in name:
        return None
    name = re.sub(r"^/([A-Za-z])/", r"\1:/", name) if workspace.drive else name
    try:
        return (workspace / name).resolve().relative_to(workspace).as_posix()
    except (OSError, ValueError):
        return None


@dataclass
class ResumeContext:
    text: str
    covered: dict
    failed_edits: set = field(default_factory=set)

    def missing_read(self, arguments, workspace):
        path = workspace_path(workspace, arguments.get("path"))
        offset, limit = arguments.get("offset"), arguments.get("limit")
        reason = arguments.get("reason")
        if (path in (None, ".") or type(offset) is not int or type(limit) is not int
                or offset < 1 or not 1 <= limit <= MAX_MISSING_LINES or not isinstance(reason, str) or not reason.strip()):
            return None
        known = self.covered.get(path, set())
        end = offset + limit
        first = next((number for number in range(offset, end) if number not in known), None)
        if first is None:
            return None
        stop = next((number for number in range(first + 1, end) if number in known), end)
        return {"path": (workspace / path).as_posix(), "offset": first, "limit": stop - first}


def edit_rejection(arguments, workspace, context=None):
    """Reject a no-op or an exact edit from an attempt the verifier rejected."""
    path = workspace_path(workspace, arguments.get("path"))
    old, new = arguments.get("oldString"), arguments.get("newString")
    if path in (None, ".") or not isinstance(old, str) or not isinstance(new, str):
        return None
    old, new = (value.replace("\r\n", "\n") for value in (old, new))
    if old == new:
        return "unchanged"
    if context and (path, old, new) in context.failed_edits:
        return "previously-failed"
    return None


def _check_action(action, workspace, context, events):
    name, arguments = action["name"], action["arguments"]
    if name == "read_missing" and context:
        missing = context.missing_read(arguments, workspace)
        if missing:
            events["missingRead"] = missing
            return {"name": "read", "arguments": missing}, None
        events["rejectedRead"] = arguments
        return action, "The requested lines are already visible or the read was invalid. Make the edit from the available source."
    if name == "edit":
        reason = edit_rejection(arguments, workspace, context)
        if reason:
            events.setdefault("rejectedEdits", []).append({"reason": reason, "proposal": events.get("action", action)})
            why = ("The proposed edit would leave the current code unchanged." if reason == "unchanged"
                   else "The independent verifier already rejected this exact edit.")
            return action, (
                f"{why} No file was modified. Current target lines:\n{arguments['oldString'][:2400]}\n\n"
                "Propose a different source change that makes the verifier's observed result match the expected result. "
                "Use the retained context and preserve the other requirements."
            )
    return action, None


def revise_resumed_action(action, workspace, context, reask, events):
    """Validate a normalized tool action and call the edit-only proposer at most once."""
    action, correction = _check_action(action, workspace, context, events)
    if not correction:
        return action
    action, correction = _check_action(reask(correction), workspace, context, events)
    if not correction:
        return action
    message = "The revised proposal still did not provide an acceptable source change."
    events["text"] = message
    return {"name": "finish", "arguments": {"status": message}}


def retained_context(messages, workspace):
    workspace = workspace.resolve()
    users = [m["content"] for m in messages if m.get("role") == "user" and isinstance(m.get("content"), str)]
    if len(users) < 2:
        return None

    calls, evidence, shifted = {}, [], {}
    unverified_edits, failed_edits = set(), set()
    for index, message in enumerate(messages, 1):
        if message.get("role") == "user" and isinstance(message.get("content"), str) and VERIFIER_FEEDBACK in message["content"]:
            failed_edits.update(unverified_edits)
            unverified_edits.clear()
        for call in message.get("tool_calls") or ():
            function = call.get("function", {})
            if function.get("name") in {"read", "edit"} and call.get("id"):
                try:
                    arguments = json.loads(function.get("arguments", ""))
                    path = workspace_path(workspace, arguments.get("path"))
                except (AttributeError, TypeError, ValueError):
                    continue
                if path not in (None, "."):
                    calls[call["id"]] = (function["name"], path, arguments)
        if message.get("role") != "tool":
            continue
        request = calls.pop(message.get("tool_call_id"), None)
        result = message.get("content")
        if request is None or not isinstance(result, str):
            continue
        name, path, arguments = request
        if name == "read" and result.startswith("Read file "):
            rows = NUMBERED_LINE.findall(result[:6400])
            if rows:
                output = "\n".join(f"{line}: {text}" for line, text in rows)
                evidence.append((index, path, f"Read {path}:\n{output}", {int(line) for line, _ in rows}))
        if name == "edit" and result.startswith("Edited "):
            old, new = arguments.get("oldString"), arguments.get("newString")
            if isinstance(old, str) and isinstance(new, str):
                unverified_edits.add((path, old.replace("\r\n", "\n"), new.replace("\r\n", "\n")))
                if old.count("\n") != new.count("\n"):
                    shifted[path] = index
                evidence.append((index, path, f"Applied edit in {path}:\nBefore:\n{old[:3000]}\nAfter:\n{new[:3000]}", set()))
    if not evidence:
        return None

    # Only block ranges whose contents are actually shown in the compact request.
    covered = {}
    for name, excerpt in EXCERPT.findall(users[0]):
        path = workspace_path(workspace, name)
        if path not in (None, ".") and path not in shifted:
            covered.setdefault(path, set()).update(int(line) for line, _ in NUMBERED_LINE.findall(excerpt))
    retained = []
    for index, path, description, lines in evidence[-3:]:
        stale = bool(lines and index < shifted.get(path, 0))
        if not stale:
            covered.setdefault(path, set()).update(lines)
        retained.append(description + ("\nLine numbers precede a later edit." if stale else ""))
    chronological = "\n\n".join(retained)
    text = (
        f"Original task and any initial source excerpt:\n{users[0]}\n\n"
        f"Completed tool results and applied edits, in order:\n{chronological}\n\n"
        f"Latest recovery instruction and verifier observations:\n{users[-1]}"
    )
    return ResumeContext(text, covered, failed_edits)
