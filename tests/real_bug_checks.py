"""Independent tests adapted from the upstream regression cases, using only the stdlib."""

import faulthandler
from io import StringIO
import json
import linecache
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Event, Lock, Thread, current_thread
from unittest.mock import patch


def tenumerate():
    from tqdm.contrib import tenumerate

    failures = []
    for initial in (0, 11, -3):
        values = ["a", "b", "c"]
        expected = list(enumerate(values, initial))
        check = f"tenumerate pairs for start={initial}"
        try:
            actual = list(tenumerate(values, initial, file=StringIO()))
        except (TypeError, ValueError) as error:
            failures.append({"check": check, "observed": f"{type(error).__name__}: {error}", "expected": str(expected)})
            continue
        if actual != expected:
            failures.append({"check": check, "observed": str(actual), "expected": str(expected)})
    if failures:
        report_failures(failures)


def report_failures(failures, hint=None):
    print(json.dumps({"hint": hint, "failures": failures}))
    sys.exit(1)


def bar_truth(case):
    from tqdm import tqdm

    if case == "tqdm-5":
        failures = []
        for description, iterable, total, expected in (
            ("nonempty list", [1, 2, 3], None, 3),
            ("empty list", [], None, 0),
            ("explicit positive total", [1, 2, 3], 7, 7),
            ("explicit zero total", [1, 2, 3], 0, 0),
            ("unsized iterator", iter([1]), None, None),
        ):
            with tqdm(iterable, total=total, file=StringIO(), disable=True) as run:
                observed = getattr(run, "total", "missing total attribute")
            if observed != expected:
                failures.append({"check": f"Disabled progress total for {description}",
                                 "observed": observed, "expected": expected})
        if failures:
            report_failures(failures)

    for disabled in (False, True):
        for total, expected in ((0, False), (7, True)):
            with tqdm(total=total, file=StringIO(), disable=disabled) as run:
                assert bool(run) is expected
        for values in ([], [0]):
            with tqdm(values, file=StringIO(), disable=disabled) as run:
                assert bool(run) is bool(values)
        if case == "tqdm-3":
            for values in (iter(()), iter([0])):
                with tqdm(values, file=StringIO(), disable=disabled) as run:
                    assert bool(run)
        with tqdm(file=StringIO(), disable=disabled) as run:
            try:
                bool(run)
            except TypeError:
                pass
            else:
                raise AssertionError("A bar with neither an iterable nor a total has no truth value")


def scaled_generator():
    from tqdm import tqdm

    output = StringIO()
    assert list(tqdm((x for x in range(10)), file=output, unit_scale=10)) == list(range(10))
    assert "100it" in output.getvalue()
    output = StringIO()
    assert list(tqdm(range(2), file=output, unit_scale=10)) == [0, 1]
    assert "20/20" in output.getvalue()


def custom_repr():
    from pysnooper import snoop

    def check(representations, expected):
        stream = StringIO()

        @snoop(stream, custom_repr=representations)
        def fn():
            observed = [5, 6]
            return sum(observed)

        assert fn() == 11
        assert expected in stream.getvalue()

    check((list, lambda _: "single-rule"), "observed = single-rule")
    check(((tuple, repr), (list, lambda _: "multiple-rules")), "observed = multiple-rules")


def file_output():
    from pysnooper import snoop

    with TemporaryDirectory() as folder:
        path = Path(folder) / "trace.txt"
        path.write_text("keep-this-line\n", encoding="ascii")

        @snoop(str(path))
        def logged(initial):
            added = initial + 3
            return added

        assert logged(7) == 10
        assert logged(20) == 23
        output = path.read_text(encoding="ascii")
        assert output.startswith("keep-this-line\n")
        assert "initial = 7" in output and "initial = 20" in output


def reentrant_lock():
    from tqdm._tqdm import TqdmDefaultWriteLock

    lock = TqdmDefaultWriteLock()
    assert lock.locks, "The default write lock must still protect concurrent writes"
    with lock:
        with lock:
            pass


def monitor_termination():
    from tqdm._monitor import TMonitor

    class NoBars:
        pass

    monitor = TMonitor(NoBars, 45)
    monitor.exit()
    monitor.join()
    assert not monitor.is_alive()


def monitor_atexit():
    from tqdm._monitor import TMonitor

    waiting = Event()
    lock = Lock()
    owner = current_thread()

    class LockedBars:
        _instances = []

        @classmethod
        def get_lock(cls):
            if current_thread() is not owner:
                waiting.set()
            return lock

    handlers = []
    with lock:
        with patch("atexit.register", side_effect=lambda handler: handlers.append(handler)):
            monitor = TMonitor(LockedBars, 0.01)
        assert waiting.wait(2), "The monitor must reach the held write lock"
        assert len(handlers) == 1
        handlers[0]()
        assert monitor.was_killed.is_set()
    monitor.join(2)
    assert not monitor.is_alive()

    waiting.clear()
    started, returned = Event(), Event()

    def explicit_exit():
        started.set()
        monitor.exit()
        returned.set()

    with lock:
        with patch("atexit.register"):
            monitor = TMonitor(LockedBars, 0.01)
        assert waiting.wait(2), "The explicit-exit monitor must reach the held write lock"
        caller = Thread(target=explicit_exit, daemon=True)
        caller.start()
        assert started.wait(1), "The explicit exit caller must start"
        returned_early = returned.wait(0.35)
    caller.join(2)
    monitor.join(2)
    assert not returned_early, "Explicit monitor.exit returned before its worker could stop"
    assert returned.is_set() and not monitor.is_alive()


HANG_CHECKS = {
    "tqdm-lock-469": reentrant_lock,
    "tqdm-monitor-527": monitor_termination,
    "tqdm-exit-1751": monitor_atexit,
}
HANG_OBSERVATIONS = {
    "tqdm-lock-469": "The same thread can enter the default write lock a second time while holding it",
    "tqdm-monitor-527": "TMonitor.exit and join return within three seconds even with a 45-second polling interval",
    "tqdm-exit-1751": "The atexit callback returns and signals the monitor while its write lock is still held",
}


def check_hang(case):
    command = [sys.executable, str(Path(__file__).resolve()), case, "--reproduce"]
    try:
        subprocess.run(command, check=True, timeout=3, capture_output=True)
    except (subprocess.TimeoutExpired, subprocess.CalledProcessError) as error:
        trace = (error.stderr or b"").decode("utf-8", errors="replace")
        print(trace, file=sys.stderr)
        observed = "timed out" if isinstance(error, subprocess.TimeoutExpired) else "raised an error"
        if isinstance(error, subprocess.CalledProcessError) and trace.strip():
            observed = trace.strip().splitlines()[-1][:200]
        locations = []
        for file, line, function in re.findall(r'File "([^"]+)", line (\d+) in (\S+)', trace):
            source = Path(file)
            if source.is_relative_to(Path.cwd()):
                name = source.relative_to(Path.cwd()).as_posix()
                statement = linecache.getline(file, int(line)).strip()[:100]
                entry = f"{name}:{line} in {function}: {statement}"
                if entry not in locations:
                    locations.append(entry)
        hint = "Observed project stack frames: " + " | ".join(locations[:3]) if locations else None
        report_failures([{"check": HANG_OBSERVATIONS[case], "observed": observed, "expected": "completed"}], hint)


if __name__ == "__main__":
    sys.path.insert(0, str(Path.cwd()))
    case = sys.argv[1]
    checks = {
        "tqdm-1": tenumerate, "tqdm-3": lambda: bar_truth(case), "tqdm-4": scaled_generator,
        "tqdm-5": lambda: bar_truth(case), "pysnooper-2": custom_repr, "pysnooper-3": file_output,
    }
    if case in HANG_CHECKS:
        if "--reproduce" in sys.argv[2:]:
            faulthandler.dump_traceback_later(1.8)
            try:
                HANG_CHECKS[case]()
            finally:
                faulthandler.cancel_dump_traceback_later()
        else:
            check_hang(case)
    else:
        checks[case]()
