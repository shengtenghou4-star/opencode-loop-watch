import json
from pathlib import Path
import unittest

from adapters.opencode_resume import retained_context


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


if __name__ == "__main__":
    unittest.main()
