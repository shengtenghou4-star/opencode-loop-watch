"""Drive the shipped OpenCode TUI in an isolated Windows pseudoterminal."""

import argparse
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread
import time

import pyte
from winpty import PtyProcess

from fixture import FIXTURES, MODEL, RESULT, ScriptedProvider, configuration, handler_for, session_counts


PLUGIN = Path(__file__).resolve().parents[1]
WARNING = "Possible read loop"
PROMPT = "Read alpha.txt, beta.txt and gamma.txt. Then create result.txt in this folder."


def drain(process, frames):
    start = time.monotonic()
    try:
        while True:
            chunk = process.read(4096)
            frames.append((time.monotonic() - start, chunk))
    except (EOFError, OSError):
        pass


def saw_warning(frames):
    screen = pyte.Screen(120, 32)
    stream = pyte.Stream(screen)
    for _, chunk in frames:
        stream.feed(chunk)
        rendered = " ".join(" ".join(screen.display).split())
        if WARNING in rendered and "Reread 3 files across 3 auto-compactions" in rendered:
            return True
    return False


def wait_for(condition, process, description, timeout=20):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline and process.isalive():
        if condition():
            return
        time.sleep(0.05)
    if not condition():
        raise RuntimeError(f"OpenCode TUI did not {description}")


def run(binary, window, output):
    with TemporaryDirectory(prefix="loop-watch-tui-") as tmp:
        scratch = Path(tmp)
        project = scratch / "project"
        project.mkdir()
        for name in FIXTURES:
            (project / name).write_text(f"{name} local test fixture data\n" * 400, encoding="utf-8")
        plugin = project / ".opencode" / "plugins" / PLUGIN.name
        plugin.mkdir(parents=True)
        for name in ("package.json", "read-loop.js", "tui.js"):
            shutil.copyfile(PLUGIN / name, plugin / name)

        provider = ScriptedProvider(project)
        with ThreadingHTTPServer(("127.0.0.1", 0), handler_for(provider)) as server:
            Thread(target=server.serve_forever, daemon=True).start()
            names = {
                "PATH", "PATHEXT", "COMSPEC", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "USERPROFILE", "SYSTEMDRIVE",
                "APPDATA", "LOCALAPPDATA",
            }
            env = {key: value for key, value in os.environ.items() if key.upper() in names}
            for kind in ("CONFIG", "DATA", "CACHE", "STATE"):
                directory = scratch / kind.lower()
                directory.mkdir()
                env[f"XDG_{kind}_HOME"] = str(directory)
            cfg = configuration(server, window, False)
            cfg["model"] = f"fixture/{MODEL}"
            cfg["plugins"] = ["-opencode.provider.azure"]
            env.update(
                OPENCODE_CONFIG_DIR=str(scratch / "config"),
                OPENCODE_CONFIG_CONTENT=json.dumps(cfg),
                OPENCODE_DISABLE_MODELS_FETCH="1",
                OPENCODE_DISABLE_CLAUDE_CODE="1",
                OPENCODE_DISABLE_AUTOUPDATE="1",
                TERM="xterm-256color",
            )
            process = PtyProcess.spawn(
                [str(binary), "--standalone", str(project)], cwd=str(project), env=env, dimensions=(32, 120),
            )
            frames = []
            reader = Thread(target=drain, args=(process, frames), daemon=True)
            reader.start()

            def terminal():
                return "".join(chunk for _, chunk in frames)

            narrow = window == 65536
            final_text = "Fixture stopped after three summaries." if narrow else "Wrote result.txt."
            try:
                wait_for(lambda: "Ask anything" in terminal(), process, "show the prompt")
                process.write(PROMPT + "\r")
                wait_for(lambda: final_text in terminal(), process, "finish the scripted run")
                result = project / "result.txt"
                verified = result.is_file() and result.read_text(encoding="utf-8") == RESULT
                reads, compactions = session_counts(scratch)
                warning = saw_warning(list(frames))
                summary = {"window": window, "reads": reads, "compactions": compactions, "wrote": verified, "warned": warning}
                expected = (9, 3, False, True) if narrow else (3, 0, True, False)
                if (reads, compactions, verified, warning) != expected:
                    raise AssertionError(summary)
                return summary
            finally:
                if process.isalive():
                    try:
                        process.write("\x03")
                    except EOFError:
                        pass
                reader.join(timeout=2)
                process.close(force=True)
                server.shutdown()
                (output / f"{window}.terminal.txt").write_text(terminal(), encoding="utf-8")
                (output / f"{window}.frames.json").write_text(json.dumps(frames), encoding="utf-8")
                (output / f"{window}.events.json").write_text(json.dumps(provider.events, indent=2), encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("opencode", type=Path)
    parser.add_argument("--output", type=Path, default=Path("results"))
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    executable = args.opencode.resolve(strict=True)
    version = subprocess.check_output([str(executable), "--version"], text=True).strip()
    cases = [run(executable, window, args.output) for window in (65536, 98304)]
    report = json.dumps({"version": version, "runs": cases}, indent=2)
    (args.output / "smoke-results.json").write_text(report + "\n", encoding="utf-8")
    print(report)
