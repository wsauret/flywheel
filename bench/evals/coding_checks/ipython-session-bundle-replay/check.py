"""Supplementary check for ipython-session-bundle-replay. Usage: python3 -I check.py [result.json]

Exit 0: every case passes. Exit 1: a case fails. Exit 2: the check itself could not run.
Each case quotes the instruction.md text that states the behavior. Magic lines never quote a path or a pattern,
because the instruction does not say how quotes are read. Where the instruction leaves a choice open (the exception
type of a second start, whether the cells that hold the magic are events, where a relative path points after %cd,
an empty execute_result), every permitted result passes.
"""
import json, os, sys, tempfile, zipfile
from datetime import datetime
from pathlib import Path

OUT = Path(sys.argv[1] if len(sys.argv) > 1 else "/logs/verifier/check.json")
TMP = Path(tempfile.mkdtemp(prefix="bundle-check-")).resolve()
CASES = []
ip = sb = None


def case(function):
    CASES.append(function)
    return function


def equal(label, actual, wanted):
    assert actual == wanted, f"{label}: got {actual!r}, want {wanted!r}"


def raises(label, kind, function, *args, **kwargs):
    try:
        function(*args, **kwargs)
    except kind as error:
        return error
    except Exception as error:
        raise AssertionError(f"{label}: raised {type(error).__name__}, want {kind.__name__}") from error
    raise AssertionError(f"{label}: did not raise")


def magic(line):
    return ip.run_line_magic("session_bundle", line)


def run(*cells, store_history=True):
    for cell in cells:
        ip.run_cell(cell, store_history=store_history)


def iso(value):
    datetime.fromisoformat(value.replace("Z", "+00:00"))


def read(path):
    """Read a recorded bundle without the code under test and assert the stated format."""
    with zipfile.ZipFile(path) as archive:
        meta = json.loads(archive.read("metadata.json"))
        text = archive.read("events.jsonl").decode("utf-8")
    events = [json.loads(line) for line in text.split("\n") if line.strip()]
    equal("format", meta["format"], "ipython-session-bundle")
    iso(meta["created_at"])
    assert {"format_version", "ipython_version", "python_version", "platform", "redactions"} <= set(meta), sorted(meta)
    equal("event_count", meta.get("event_count", len(events)), len(events))
    equal("seq", [event["seq"] for event in events], list(range(1, len(events) + 1)))
    for event in events:
        equal("type", event["type"], "cell")
        iso(event["recorded_at"])
        assert event["execution_count"] is None or type(event["execution_count"]) is int, event["execution_count"]
        result = event["execute_result"]
        assert result == {} or isinstance(result["text/plain"], str), result
        if event["success"] is False:
            error = event["error"]
            assert {"ename", "evalue"} <= set(error), sorted(error)
            trace = error["traceback"]
            assert isinstance(trace, list) and trace and all(isinstance(line, str) for line in trace), trace
    return meta, events, text


def record(path, *cells, **options):
    ip.start_session_bundle(str(path), **options)
    run(*cells)
    ip.stop_session_bundle()
    return read(path)


def strings(value):
    if isinstance(value, dict):
        for key, item in value.items():
            yield key
            yield from strings(item)
    elif isinstance(value, list):
        for item in value:
            yield from strings(item)
    elif isinstance(value, str):
        yield value


IDLE = {"recording": False, "path": None}


# "`start <path> [--overwrite] [--redact PATTERN]...`", "`status` -> {"recording": bool, "path": str | null}", "`stop`"
@case
def magic_start_status_stop(tmp):
    path = tmp / "a.ipybundle"
    equal("status before start", magic("status"), IDLE)
    magic(f"start {path}")
    equal("status while recording", magic("status"), {"recording": True, "path": str(path)})
    equal("session_bundle_status() has the same shape", ip.session_bundle_status(), magic("status"))
    run("10")
    magic("stop")
    equal("status after stop", magic("status"), IDLE)
    run("20")
    equal("recorded cells", [event["code"].strip() for event in read(path)[1]], ["10"])


# "with `--overwrite`, it must replace the bundle and start fresh"; "redactions (... in the same order the patterns were provided"
@case
def magic_overwrite_and_repeated_redact(tmp):
    path = tmp / "a.ipybundle"
    record(path, "old = 1", "old = 2")
    magic(f"start {path} --redact ZULU --overwrite --redact ALPHA")
    run('print("ZULU ALPHA")')
    magic("stop")
    meta, events, text = read(path)
    equal("redactions", meta["redactions"], ["ZULU", "ALPHA"])
    equal("stdout", [event["stdout"] for event in events], ["<redacted> <redacted>\n"])
    assert "ZULU" not in text and "ALPHA" not in text, text


# "If `<path>` exists, `start` must raise `FileExistsError` unless `--overwrite` is provided"
@case
def magic_existing_path(tmp):
    path = tmp / "a.ipybundle"
    record(path, "kept = 1")
    before = path.read_bytes()
    raises("start on an existing path", FileExistsError, magic, f"start {path}")
    equal("status after the refused start", magic("status"), IDLE)
    equal("the existing bundle is unchanged", path.read_bytes() == before, True)


# "record an IPython session to one file and later replay it", with the magic typed as cells, as a user does
@case
def magic_cells_record_and_replay(tmp):
    path = tmp / "a.ipybundle"
    run(f"%session_bundle start {path}", "total = 1", "total += 1\ntotal", "%session_bundle stop")
    equal("status after the stop cell", ip.session_bundle_status(), IDLE)
    codes = [event["code"].strip() for event in read(path)[1] if "session_bundle" not in event["code"]]
    equal("recorded cells", codes, ["total = 1", "total += 1\ntotal"])
    ip.user_ns.pop("total")
    sb.replay_session_bundle(ip, str(path))
    equal("total after replay", ip.user_ns.get("total"), 2)


# "`start` must raise if a recording is already active"
@case
def second_start_raises(tmp):
    path, other = tmp / "a.ipybundle", tmp / "b.ipybundle"
    ip.start_session_bundle(str(path))
    run("1")
    raises("start(overwrite=True) on the active path", Exception, ip.start_session_bundle, str(path), overwrite=True)
    raises("start on another path", Exception, ip.start_session_bundle, str(other))
    raises("magic start --overwrite", Exception, magic, f"start {path} --overwrite")
    raises("session_bundle_recorder", Exception, sb.session_bundle_recorder(ip, str(other)).__enter__)
    equal("status", ip.session_bundle_status(), {"recording": True, "path": str(path)})
    run("2")
    ip.stop_session_bundle()
    equal("recorded cells", [event["code"].strip() for event in read(path)[1]], ["1", "2"])


# "context manager that starts recording on enter and stops recording on exit, equivalent to using
# `start_session_bundle` / `stop_session_bundle` directly, and passing through `overwrite` / `redact` options"
@case
def recorder_is_equivalent_to_start_and_stop(tmp):
    path = tmp / "a.ipybundle"
    with sb.session_bundle_recorder(ip, str(path)):
        equal("status inside", ip.session_bundle_status(), {"recording": True, "path": str(path)})
        raises("start inside", Exception, ip.start_session_bundle, str(tmp / "b.ipybundle"))
        run("1")
    equal("status after", ip.session_bundle_status(), IDLE)
    raises("existing path", FileExistsError, sb.session_bundle_recorder(ip, str(path)).__enter__)

    def body():
        with sb.session_bundle_recorder(ip, str(path), overwrite=True, redact=["ZULU"]):
            run('"ZULU"', "2")
            raise KeyError("body")

    raises("an error in the body propagates", KeyError, body)
    equal("status after an error in the body", ip.session_bundle_status(), IDLE)
    meta, events, text = read(path)
    equal("redactions and events", (meta["redactions"], len(events), "ZULU" in text), (["ZULU"], 2, False))


# "record an IPython session to one file"
@case
def one_file_after_directory_change(tmp):
    (tmp / "project").mkdir()
    os.chdir(tmp)
    ip.start_session_bundle("a.ipybundle")
    run("a = 1", "%cd -q project", "b = 2")
    ip.stop_session_bundle()
    files = {str(path.relative_to(tmp)): len(read(path)[1]) for path in sorted(tmp.rglob("*.ipybundle"))}
    assert list(files.values()) == [3], f"3 cells must be in one file, got {files}"


# "`stdout` must contain only explicit writes to `sys.stdout` ... not displayhook expression results"
@case
def stdout_only_explicit_writes(tmp):
    _, events, _ = record(
        tmp / "a.ipybundle",
        "import sys\nprint('one')\nsys.stdout.write('two')\nsys.stdout.writelines(['3\\n', '4\\n'])\n'value'",
        "[1, 2]",
        "1 +",
        "print('before')\n1/0",
        "print('err', file=sys.stderr)",
    )
    equal("stdout", [event["stdout"] for event in events], ["one\ntwo3\n4\n", "", "", "before\n", ""])
    equal("results", [event["execute_result"]["text/plain"] for event in events[:2]], ["'value'", "[1, 2]"])
    equal("stderr", events[4]["stderr"], "err\n")


# "If execution failed (`success=false`), the event must also include `error` with `ename`, `evalue`, and `traceback`"
@case
def errors_of_every_kind(tmp):
    _, events, _ = record(tmp / "a.ipybundle", "1 +", "if 1:\nx", "assert False, 'why'", "raise SystemExit(3)", "5")
    equal("success", [event["success"] for event in events], [False] * 4 + [True])
    names = ["SyntaxError", "IndentationError", "AssertionError", "SystemExit"]
    equal("ename", [event["error"]["ename"] for event in events[:4]], names)
    equal("evalue", events[2]["error"]["evalue"], "why")


# "those literal strings must not appear anywhere in `events.jsonl`; replace occurrences with `<redacted>`"
@case
def redaction_is_literal_and_complete(tmp):
    patterns = ["a.b", 'pass"word', "clé", "SECRET"]
    _, events, text = record(
        tmp / "a.ipybundle",
        "import sys\nprint('a.b axb')",
        "'pass\"word'",
        "print('clé')",
        "x = sys.stdout.write('SEC'), sys.stdout.write('RET\\n')",
        "x = sys.stderr.write('SEC'), sys.stderr.write('RET\\n')",
        "raise ValueError('SEC' + 'RET')",
        redact=patterns,
    )
    leaks = [(pattern, value) for pattern in patterns for value in [text, *strings(events)] if pattern in value]
    equal("leaks", [(pattern, value[:80]) for pattern, value in leaks], [])
    equal("stdout", events[0]["stdout"], "<redacted> axb\n")
    equal("result", events[1]["execute_result"]["text/plain"], "'<redacted>'")
    equal("split writes", (events[3]["stdout"], events[4]["stderr"]), ("<redacted>\n", "<redacted>\n"))
    equal("evalue", events[5]["error"]["evalue"], "<redacted>")


# "Each `events.jsonl` line is one cell event"; "`load_session_bundle(path)` -> `(metadata, events)`". JSON leaves
# U+0085, U+2028 and U+2029 unescaped, and str.splitlines() breaks a line at each of them.
@case
def unicode_line_separators_round_trip(tmp):
    path, value = tmp / "a.ipybundle", "a\u2028b\u2029c\u0085d"
    record(path, f"text = {ascii(value)}", "print(text)")
    equal("validation errors", sb.validate_session_bundle(str(path), strict=False), [])
    _, events = sb.load_session_bundle(str(path))
    equal("events", [event["stdout"] for event in events], ["", value + "\n"])
    ip.user_ns.pop("text")
    sb.replay_session_bundle(ip, str(path))
    equal("text after replay", ip.user_ns.get("text"), value)


# "When `store_history=True`, replay must advance `shell.execution_count` once per replayed cell;
# when `store_history=False`, replay must not."
@case
def replay_counts(tmp):
    path = tmp / "a.ipybundle"
    record(path, "r = 1", "1 +", "r = 2", "1/0", "r = 3")
    for stop_on_error, store_history, advance, value in [(True, True, 2, 1), (False, True, 5, 3), (True, False, 0, 1), (False, False, 0, 3)]:
        ip.user_ns.pop("r", None)
        before = ip.execution_count
        sb.replay_session_bundle(ip, str(path), stop_on_error=stop_on_error, store_history=store_history)
        label = f"stop_on_error={stop_on_error} store_history={store_history}"
        equal(label, (ip.execution_count - before, ip.user_ns.get("r")), (advance, value))


META = {"format": "ipython-session-bundle", "format_version": 1, "created_at": "2026-01-01T00:00:00+00:00",
        "ipython_version": "9.0", "python_version": "3.12", "platform": "test", "redactions": []}
EVENT = {"type": "cell", "seq": 1, "recorded_at": "2026-01-01T00:00:01Z", "execution_count": None, "code": "x = 1",
         "success": True, "stdout": "", "stderr": "", "execute_result": {}}
ERROR = {"ename": "E", "evalue": "", "traceback": ["E"]}


def without(value, key):
    return {name: item for name, item in value.items() if name != key}


# "`validate_session_bundle` ... list of human-readable error strings describing schema or invariants violations"
@case
def validate_accepts_valid_bundles(tmp):
    events = [EVENT, {**EVENT, "seq": 2, "execute_result": {"text/plain": ""}}, {**EVENT, "seq": 3, "success": False, "error": ERROR}]
    for label, meta, items in [("empty", META, []), ("no event_count", META, events), ("event_count", {**META, "event_count": 3}, events)]:
        path = sb.save_session_bundle(str(tmp / f"{label}.ipybundle"), meta, items)
        equal(label, sb.validate_session_bundle(str(path)), [])


# The same sentence, and "in strict mode; it must expose `.bundle_path` ... and `.errors`". Each entry breaks one stated rule.
@case
def validate_reports_each_violation(tmp):
    bad = {f"metadata without {key}": (without(META, key), [EVENT]) for key in META}
    bad |= {f"event without {key}": (META, [without(EVENT, key)]) for key in EVENT}
    bad |= {f"error without {key}": (META, [{**EVENT, "success": False, "error": without(ERROR, key)}]) for key in ERROR}
    for key, value in [("format", "zip"), ("format_version", 0), ("created_at", "yesterday"), ("redactions", "x"), ("event_count", 2), ("event_count", "1")]:
        bad[f"metadata {key}={value!r}"] = ({**META, key: value}, [EVENT])
    for key, value in [("type", "note"), ("seq", 2), ("recorded_at", "noon"), ("execution_count", "1"), ("execute_result", {"text/html": "x"}), ("execute_result", {"text/plain": 1})]:
        bad[f"event {key}={value!r}"] = (META, [{**EVENT, key: value}])
    bad["seq gap"] = (META, [EVENT, {**EVENT, "seq": 3}])
    bad["failed event without error"] = (META, [{**EVENT, "success": False}])
    bad["empty traceback"] = (META, [{**EVENT, "success": False, "error": {**ERROR, "traceback": []}}])
    path, missed = tmp / "a.ipybundle", []
    for label, (meta, events) in bad.items():
        write(path, {"metadata.json": json.dumps(meta), "events.jsonl": "".join(json.dumps(event) + "\n" for event in events)})
        if not violations(label, path):
            missed.append(label)
    path.write_text("not a zip archive")
    if not violations("not a ZIP archive", path):
        missed.append("not a ZIP archive")
    for absent, name, content in [("metadata.json", "events.jsonl", ""), ("events.jsonl", "metadata.json", json.dumps(META))]:
        write(path, {name: content})
        if not violations(f"no {absent}", path):
            missed.append(f"no {absent}")
    equal("violations not reported", missed, [])


def write(path, members):
    """Write a bundle without the code under test: save_session_bundle may refuse or correct an invalid one."""
    with zipfile.ZipFile(path, "w") as archive:
        for name, content in members.items():
            archive.writestr(name, content)


def violations(label, path):
    """The non-strict error list, after the strict call was seen to report the same bundle."""
    errors = sb.validate_session_bundle(str(path), strict=False)
    if errors:
        error = raises(f"strict: {label}", sb.SessionBundleValidationError, sb.validate_session_bundle, str(path))
        equal(f"strict: {label}", (error.bundle_path, bool(error.errors)), (path, True))
    return errors


def main():
    global ip, sb
    os.environ["IPYTHONDIR"] = str(TMP / "ipython")
    from traitlets.config import Config
    cases = {}
    try:
        from IPython.terminal.interactiveshell import TerminalInteractiveShell
        from IPython.core import sessionbundle as sb
        config = Config()
        config.TerminalInteractiveShell.simple_prompt = True
        config.HistoryManager.hist_file = ":memory:"
        ip = TerminalInteractiveShell.instance(config=config)
    except Exception as error:  # the submitted code does not load
        cases["imports"] = repr(error)[:300]
    else:
        import IPython
        assert Path(IPython.__file__).is_relative_to("/app"), IPython.__file__
        for function in CASES:
            directory = TMP / function.__name__
            directory.mkdir()
            try:
                function(directory)
                cases[function.__name__] = "ok"
            except Exception as error:
                cases[function.__name__] = f"{type(error).__name__}: {error}"[:600]
            finally:
                os.chdir("/")
                try:
                    ip.stop_session_bundle()
                except Exception:  # no recording was left active
                    pass
    passed = all(message == "ok" for message in cases.values())
    OUT.write_text(json.dumps({"result": "pass" if passed else "fail", "cases": cases}, ensure_ascii=False, indent=1))
    return 0 if passed else 1


if __name__ == "__main__":
    try:
        code = main()
    except Exception as error:
        print("CHECK error", repr(error), file=sys.stderr)
        code = 2
    sys.exit(code)
