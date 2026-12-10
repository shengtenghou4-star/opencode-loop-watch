"""Independent tests adapted from the upstream regression cases, using only the stdlib."""

from io import StringIO
from pathlib import Path
import sys
from tempfile import TemporaryDirectory


def tenumerate():
    from tqdm.contrib import tenumerate

    for initial in (0, 11, -3):
        values = ["a", "b", "c"]
        assert list(tenumerate(values, initial, file=StringIO())) == list(enumerate(values, initial))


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


if __name__ == "__main__":
    sys.path.insert(0, str(Path.cwd()))
    case = sys.argv[1]
    checks = {
        "tqdm-1": tenumerate, "tqdm-3": lambda: bar_truth(case), "tqdm-4": scaled_generator,
        "tqdm-5": lambda: bar_truth(case), "pysnooper-2": custom_repr, "pysnooper-3": file_output,
    }
    checks[case]()
