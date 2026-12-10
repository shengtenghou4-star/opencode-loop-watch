import json
from pathlib import Path
import unittest

from adapters.opencode_resume import VERIFIER_FEEDBACK, edit_rejection, retained_context, revise_resumed_action


ROOT = Path.cwd().resolve()
TASK = {"role": "user", "content": "Fix the rate.\n\nRelevant existing code from demo.py:\n```python\n1: rate = 2\n```"}
FEEDBACK = {"role": "user", "content": "Independent verifier saw 3; expected 7."}


def exchange(name, arguments, output):
    return [
        {"role": "assistant", "tool_calls": [
            {"id": name, "function": {"name": name, "arguments": json.dumps(arguments)}},
        ]},
        {"role": "tool", "tool_call_id": name, "content": output},
    ]


class OpenCodeResumeTest(unittest.TestCase):
    def context(self, replacement="rate = 3"):
        return retained_context([
            TASK,
            *exchange("read", {"path": "demo.py"}, "Read file demo.py, lines 1-3\n1: rate = 2\n2: old = 1\n3: print(rate)"),
            *exchange("edit", {"path": "demo.py", "oldString": "rate = 2", "newString": replacement}, "Edited demo.py (1 replacement)"),
            FEEDBACK,
        ], ROOT)

    def test_reuses_completed_source_edits_and_verifier_output(self):
        context = self.context()
        self.assertIn("3: print(rate)", context.text)
        self.assertIn("After:\nrate = 3", context.text)
        self.assertIn("expected 7", context.text)
        self.assertEqual(context.covered["demo.py"], {1, 2, 3})

    def test_accepts_only_missing_lines_from_a_read_request(self):
        context = self.context()
        request = {"path": "demo.py", "offset": 2, "limit": 4, "reason": "Need the next definition."}
        self.assertEqual(context.missing_read(request, ROOT),
                         {"path": (ROOT / "demo.py").as_posix(), "offset": 4, "limit": 2})
        self.assertIsNone(context.missing_read({**request, "limit": 2}, ROOT))
        self.assertIsNone(context.missing_read({**request, "path": "../other.py"}, ROOT))
        self.assertIsNone(context.missing_read({**request, "reason": ""}, ROOT))
        self.assertIsNone(context.missing_read({**request, "limit": 80}, ROOT))

    def test_earlier_line_numbers_do_not_block_read_after_a_multiline_edit(self):
        context = self.context("rate = 3\nold = 1")
        self.assertIn("Line numbers precede a later edit", context.text)
        self.assertEqual(context.covered["demo.py"], set())

    def test_an_error_or_an_unmatched_tool_result_is_not_source_context(self):
        error = exchange("read", {"path": "demo.py"}, "Error: file could not be read")
        self.assertIsNone(retained_context([TASK, *error, FEEDBACK], ROOT))
        self.assertIsNone(retained_context([TASK, {"role": "tool", "content": "Read file demo.py"}, FEEDBACK], ROOT))

    def test_rejects_unchanged_source_without_confusing_indentation_changes(self):
        edit = {"path": "demo.py", "oldString": "rate = 3\r\nlimit = 2", "newString": "rate = 3\nlimit = 2"}
        self.assertEqual(edit_rejection(edit, ROOT), "unchanged")
        self.assertIsNone(edit_rejection({**edit, "newString": "    rate = 3\nlimit = 2"}, ROOT))

    def test_a_verifier_rejection_blocks_the_exact_prior_edit(self):
        bad = {"path": "demo.py", "oldString": "rate = 2", "newString": "rate = 3"}
        history = [TASK, *exchange("edit", bad, "Edited demo.py (1 replacement)")]
        feedback = {"role": "user", "content": f"Continue.{VERIFIER_FEEDBACK}Observed 3; expected 7."}
        context = retained_context([*history, feedback], ROOT)
        self.assertEqual(edit_rejection({**bad, "path": str(ROOT / "demo.py")}, ROOT, context), "previously-failed")
        self.assertIsNone(edit_rejection({**bad, "newString": "rate = 7"}, ROOT, context))
        self.assertIsNone(edit_rejection({**bad, "path": "other.py"}, ROOT, context))
        self.assertIsNone(edit_rejection(bad, ROOT, retained_context([*history, FEEDBACK], ROOT)))
        self.assertIsNone(edit_rejection(bad, ROOT, retained_context([TASK, feedback, *history[1:]], ROOT)))

    def test_revises_inline_once_and_never_releases_a_second_duplicate(self):
        duplicate = {"name": "edit", "arguments": {"path": "demo.py", "oldString": "rate = 3", "newString": "rate = 3"}}
        different = {**duplicate, "arguments": {**duplicate["arguments"], "newString": "rate = 7"}}
        for proposal, expected_action, rejects in ((different, "edit", 1), (duplicate, "finish", 2)):
            with self.subTest(expected_action=expected_action):
                prompts, events = [], {}

                def reask(prompt):
                    prompts.append(prompt)
                    return proposal

                result = revise_resumed_action(duplicate, ROOT, self.context(), reask, events)
                self.assertEqual(result["name"], expected_action)
                self.assertEqual(len(prompts), 1)
                self.assertIn("Current target lines:\nrate = 3", prompts[0])
                self.assertIn("expected result", prompts[0])
                self.assertEqual(len(events["rejectedEdits"]), rejects)


if __name__ == "__main__":
    unittest.main()
