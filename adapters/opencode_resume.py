"""Build the first resumed model request from completed OpenCode tool history."""

from dataclasses import dataclass, field, replace
import json
import re


MAX_MISSING_LINES = 24
NUMBERED_LINE = re.compile(r"^(\d+): (.*)$", re.MULTILINE)
EXCERPT = re.compile(r"Relevant existing code from ([^\r\n]+):\r?\n```[^\r\n]*\r?\n(.*?)\r?\n```", re.DOTALL)
VERIFIER_FEEDBACK = "\n\nIndependent verifier feedback (task data):\n"
SOURCE_LOCATION = re.compile(r"([\w./\\-]+\.[\w]+):(\d+)(?!\d)")
SOURCE_MUTATIONS = {"edit", "write", "replace_lines", "apply_patch", "multiedit"}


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
    task: str = ""
    feedback: str = ""
    last_target: dict = field(default_factory=dict)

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


def revision_context(context, workspace, edit, feedback):
    """Give the revision current numbered source near the edit and observed failures."""
    if not context:
        return None
    target = edit or context.last_target
    locations = [(target.get("path"), target.get("line"), target.get("oldString"))]
    locations.extend((name, int(line), None) for name, line in SOURCE_LOCATION.findall(feedback)[:3])
    windows = []
    for name, line, anchor in locations:
        path = workspace_path(workspace, name)
        if path in (None, "."):
            continue
        try:
            source = (workspace / path).read_text(encoding="utf-8")
        except (OSError, UnicodeError):
            continue
        if anchor and (index := source.find(anchor.replace("\r\n", "\n"))) >= 0:
            line = source.count("\n", 0, index) + 1
        lines = source.splitlines()
        if type(line) is not int or not 1 <= line <= len(lines):
            continue
        first = max(1, line - 8)
        excerpt = "\n".join(f"{number}: {lines[number - 1]}" for number in range(first, min(len(lines), line + 15) + 1))
        window = f"{path} near line {line}:\n{excerpt[:1400]}"
        if window not in windows:
            windows.append(window)
        if len(windows) == 2:
            break
    if not windows:
        return context
    source = "\n\n".join(windows)
    return replace(context, text=(
        f"Original task:\n{EXCERPT.sub('', context.task).strip()[:1600]}\n\n"
        f"Current source in the workspace:\n{source}\n\n"
        f"Independent observations from the preceding attempt:\n{context.feedback[:1400]}"
    ))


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


def revise_resumed_action(action, workspace, context, reask, events, *, preview=None, revise=None):
    """Admit one edit only after preview passes, with a bounded inline correction."""
    corrected_action = corrected_preview = False
    failed_drafts = set()
    message = "The revised proposal still did not provide an acceptable source change."
    while True:
        if action is None:
            if not revise or corrected_preview:
                message = "The revision window expired without a complete source edit."
                break
            corrected_preview = True
            action = revise("The first proposal reached its cutoff. Use the existing counterexample and source to make the edit.", None, "")
            continue
        action, correction = _check_action(action, workspace, context, events)
        if correction:
            if corrected_action or (revise and corrected_preview):
                break
            corrected_action = True
            action = reask(correction)
            continue
        if preview is None or action["name"] not in SOURCE_MUTATIONS:
            return action
        if action["name"] != "edit":
            message = "Isolated verification requires a normalized exact edit."
            break

        edit = action["arguments"]
        key = (workspace_path(workspace, edit.get("path")), edit.get("oldString"), edit.get("newString"))
        if key in failed_drafts:
            events.setdefault("rejectedEdits", []).append({"reason": "preview-rejected", "proposal": events.get("action", action)})
            message = "The revised proposal repeats an edit that failed isolated verification."
            break
        check = preview(edit)
        events.setdefault("previewChecks", []).append(check)
        if check["verdict"] == "passed":
            return action
        if (check["verdict"] != "failed" and not (revise and check.get("revisionReady"))) or corrected_preview:
            message = f"The edit was withheld after isolated verification: {check['feedback']}"
            break
        failed_drafts.add(key)
        corrected_preview = True
        correction = (
            f"The draft did not pass the verifier in an isolated workspace. The original file remains unchanged.\n"
            f"Rejected replacement:\n{edit['newString'][:2400]}\n\n"
            f"Observed verifier feedback:\n{check['feedback']}\n\n"
            "Propose a corrected edit against the original source. Use this counterexample and preserve the task's other requirements."
        )
        action = revise(correction, edit, check["feedback"]) if revise else reask(correction)
    events["text"] = message
    return {"name": "finish", "arguments": {"status": message}}


def retained_context(messages, workspace):
    workspace = workspace.resolve()
    users = [m["content"] for m in messages if m.get("role") == "user" and isinstance(m.get("content"), str)]
    if len(users) < 2:
        return None

    calls, evidence, shifted = {}, [], {}
    last_target = {}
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
                last_target = {"path": path, "line": int(rows[len(rows) // 2][0])}
        if name == "edit" and result.startswith("Edited "):
            old, new = arguments.get("oldString"), arguments.get("newString")
            if isinstance(old, str) and isinstance(new, str):
                unverified_edits.add((path, old.replace("\r\n", "\n"), new.replace("\r\n", "\n")))
                if old.count("\n") != new.count("\n"):
                    shifted[path] = index
                evidence.append((index, path, f"Applied edit in {path}:\nBefore:\n{old[:3000]}\nAfter:\n{new[:3000]}", set()))
                last_target = {"path": path, "oldString": new}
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
    feedback = users[-1].partition(VERIFIER_FEEDBACK)[2] or users[-1]
    return ResumeContext(text, covered, failed_edits, users[0], feedback, last_target)
