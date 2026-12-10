from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import sys
from tempfile import TemporaryDirectory
from threading import Event, Thread
import time
import unittest

from adapters.opencode_resume import ResumeContext, revise_resumed_action, revision_context
from adapters.preview_edit import ProposalDeadline, draft_deadline, open_local_completion, preview_edit


class PreviewEditTest(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.workspace = Path(temporary.name) / "work"
        self.workspace.mkdir()
        self.target = self.workspace / "demo.py"
        self.target.write_bytes(b"rate = 3\r\nlimit = 9\r\n")
        self.verify = (
            "from pathlib import Path; import json, sys; "
            "value = int((Path(sys.argv[1]) / 'demo.py').read_text().splitlines()[0][-1]); "
            "print(json.dumps({'failures':[{'check':'rate', 'observed':value,'expected':7}]})); "
            "raise SystemExit(int(value != 7))"
        )

    def contract(self, verify=None, timeout=3000):
        return {"argv": [sys.executable, "-c", verify or self.verify, "{{workspace}}"], "timeoutMs": timeout,
                "deadlineMs": round(time.time() * 1000) + 5000}

    def propose(self, replacement):
        return {"name": "edit", "arguments": {"path": str(self.target), "oldString": "rate = 3", "newString": replacement}}

    def test_failed_preview_and_revised_pass_do_not_modify_live_files(self):
        prompts, events = [], {}

        def reask(prompt):
            prompts.append(prompt)
            self.assertEqual(self.target.read_bytes(), b"rate = 3\r\nlimit = 9\r\n")
            return self.propose("rate = 7")

        action = revise_resumed_action(self.propose("rate = 4"), self.workspace, None, reask, events,
                                       preview=lambda args: preview_edit(args, self.workspace, self.contract()))
        self.assertEqual(action, self.propose("rate = 7"))
        self.assertEqual([result["verdict"] for result in events["previewChecks"]], ["failed", "passed"])
        self.assertIn("rate: observed 4; expected 7.", prompts[0])
        self.assertEqual(self.target.read_bytes(), b"rate = 3\r\nlimit = 9\r\n")

    def test_a_failed_draft_never_passes_the_gate(self):
        for replacement, number_of_checks in (("rate = 5", 2), ("rate = 4", 1)):
            with self.subTest(replacement=replacement):
                events = {}
                action = revise_resumed_action(self.propose("rate = 4"), self.workspace, None,
                                               lambda _: self.propose(replacement), events,
                                               preview=lambda args: preview_edit(args, self.workspace, self.contract()))
                self.assertEqual(action["name"], "finish")
                self.assertEqual(len(events["previewChecks"]), number_of_checks)
                self.assertEqual(self.target.read_bytes(), b"rate = 3\r\nlimit = 9\r\n")

    def test_timeout_or_ambiguous_source_cannot_authorize_an_edit(self):
        slow = self.contract("import time; time.sleep(5)", timeout=250)
        edit = self.propose("rate = 7")["arguments"]
        self.assertEqual(preview_edit(edit, self.workspace, slow)["verdict"], "inconclusive")
        self.target.write_text("rate = 3\nrate = 3\n")
        self.assertIn("one exact source range", preview_edit(edit, self.workspace, self.contract())["feedback"])
        self.assertEqual(self.target.read_text(), "rate = 3\nrate = 3\n")

    def test_expired_draft_uses_revision_with_current_source_once(self):
        existing = ResumeContext("long transcript", {}, task="Fix the rate.", feedback="observed 3; expected 7",
                                 last_target={"path": "demo.py", "oldString": "rate = 3"})
        events = {}
        prompts = []

        def revise(prompt, draft, feedback):
            self.assertIsNone(draft)
            self.assertIn("cutoff", prompt)
            focused = revision_context(existing, self.workspace, draft, feedback)
            self.assertIn("Current source", focused.text)
            self.assertIn("1: rate = 3", focused.text)
            self.assertIn("expected 7", focused.text)
            self.assertNotIn("long transcript", focused.text)
            prompts.append(prompt)
            return self.propose("rate = 7")

        selected = revise_resumed_action(None, self.workspace, existing, self.fail, events,
                                         preview=lambda edit: preview_edit(edit, self.workspace, self.contract()),
                                         revise=revise)
        self.assertEqual(selected, self.propose("rate = 7"))
        self.assertEqual(len(prompts), 1)
        self.assertEqual(events["previewChecks"][0]["verdict"], "passed")

    def test_reserve_is_kept_inside_the_remaining_attempt(self):
        contract = {"deadlineMs": 81_000, "revisionReserveMs": 38_000}
        self.assertEqual(draft_deadline(contract, now_ms=1_000), 43_000)
        self.assertEqual(draft_deadline(contract, now_ms=65_000), 73_000)

    def test_local_proposal_socket_is_closed_at_the_draft_deadline(self):
        release = Event()

        class Stall(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                self.send_response(200)
                self.end_headers()
                release.wait(2)

        with ThreadingHTTPServer(("127.0.0.1", 0), Stall) as server:
            Thread(target=server.serve_forever, daemon=True).start()
            try:
                now = time.monotonic()
                with self.assertRaises(ProposalDeadline):
                    with open_local_completion(f"http://127.0.0.1:{server.server_port}", b"{}", round(time.time() * 1000) + 250) as stream:
                        stream.readline()
                self.assertLess(time.monotonic() - now, 1.5)
            finally:
                release.set()
                server.shutdown()


if __name__ == "__main__":
    unittest.main()
