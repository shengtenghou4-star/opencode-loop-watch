"""Independent tests adapted from the upstream regression cases, using only the stdlib."""

from io import StringIO
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Event, Lock, current_thread
from unittest.mock import patch


def tenumerate():
    from tqdm.contrib import tenumerate

    for initial in (0, 11, -3):
        values = ["a", "b", "c"]
        actual = list(tenumerate(values, initial, file=StringIO()))
        expected = list(enumerate(values, initial))
        if actual != expected:
            report_failure(f"tenumerate pairs for start={initial}", str(actual), str(expected))


def report_failure(check, observed, expected):
    print(json.dumps({"failures": [{"check": check, "observed": observed, "expected": expected}]}))
    sys.exit(1)


def bar_truth(case):
    from tqdm import tqdm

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
    try:
        subprocess.run([sys.executable, str(Path(__file__).resolve()), case, "--reproduce"],
                       check=True, timeout=3)
    except subprocess.TimeoutExpired:
        print("The historical shutdown or lock reproduction timed out.", file=sys.stderr)
        report_failure(HANG_OBSERVATIONS[case], "timed out", "completed")


if __name__ == "__main__":
    sys.path.insert(0, str(Path.cwd()))
    case = sys.argv[1]
    checks = {
        "tqdm-1": tenumerate, "tqdm-3": lambda: bar_truth(case), "tqdm-4": scaled_generator,
        "tqdm-5": lambda: bar_truth(case), "pysnooper-2": custom_repr, "pysnooper-3": file_output,
    }
    if case in HANG_CHECKS:
        if "--reproduce" in sys.argv[2:]:
            HANG_CHECKS[case]()
        else:
            check_hang(case)
    else:
        checks[case]()
