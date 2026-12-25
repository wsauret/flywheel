"""Check the conversion of SWE-rebench packages and the report that their shared verifier wrapper writes."""

import hashlib
import json
import subprocess
import sys
from pathlib import Path
from runpy import run_path

import pytest

EVALS = Path(__file__).parents[1]
WRAPPER = EVALS / "swe_rebench"
GRADER = b"grader of another source"
BASE = "a" * 40
# Reads the log through a nested module, as the real scorer does. Each line is a status and a test name.
SCORER = """
import json
from pathlib import Path
from swan.evaluation.parsers import parse

def main():
    config = json.loads((Path(__file__).parent / "config.json").read_text())
    logs = Path("/logs/verifier")
    found = parse((logs / "test.log").read_text())
    report = {
        "fail_to_pass": {name: found.get(name, "NOT_FOUND") for name in config["FAIL_TO_PASS"]},
        "pass_to_pass": {name: found.get(name, "NOT_FOUND") for name in config["PASS_TO_PASS"]},
    }
    (logs / "report.json").write_text(json.dumps(report))
    raise SystemExit(1)
"""


@pytest.fixture
def source(tmp_path: Path) -> Path:
    """Write a package in the source's own shape."""
    files = {
        "instruction.md": "Request",
        "task.toml": "[agent]\ntimeout_sec = 60.0\n[verifier]\ntimeout_sec = 30.0\n",
        "solution/solve.sh": "excluded",
        "tests/config.json": json.dumps(
            {
                "image_name": f"docker.io/swerebenchv2/owner__repo-1:v0.1.0@sha256:{'b' * 64}",
                "FAIL_TO_PASS": ["new passes", "new fails", "new never ran"],
                "PASS_TO_PASS": ["old passes"],
            }
        ),
        "tests/test_patch.diff": "hidden tests",
        "tests/build_command.sh": "true",
        "tests/test_command.sh": "run > /tmp/rebench-results.xml; cat /tmp/rebench-results.xml",
        "tests/swan_log_parsers.py": SCORER,
        "tests/strenum.py": "",
        "tests/typing_extensions.py": "",
        "tests/swan/evaluation/parsers/__init__.py": (
            "def parse(log):\n    return {name: status for status, name in (line.split(' ', 1) for line in log.splitlines())}\n"
        ),
    }
    package = tmp_path / "owner__repo-1"
    for name, content in files.items():
        path = package / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)
    return package


def _convert(source: Path) -> tuple[dict[str, bytes], dict]:
    convert = run_path(str(WRAPPER / "convert.py"))["convert"]
    convert.__globals__["GRADER_SHA256"] = hashlib.sha256(GRADER).hexdigest()
    return convert(source, GRADER, BASE)


def test_conversion_pins_every_file_and_repeats_exactly(source: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """The entry covers each written file, takes the source's limits, and leaves the reference solution out."""
    files, entry = _convert(source)

    assert (files, entry) == _convert(source)
    with monkeypatch.context() as windows:
        windows.setattr(sys, "platform", "win32")
        converted_on_windows = _convert(source)
    assert (files, entry) == converted_on_windows
    assert entry["files"] == {name: hashlib.sha256(content).hexdigest() for name, content in files.items()}
    assert not [name for name in files if name.startswith("solution")]
    assert entry["image"] == f"docker.io/swerebenchv2/owner__repo-1@sha256:{'b' * 64}"
    assert (entry["base"], entry["agent_s"], entry["verifier_s"]) == (BASE, 60, 30)
    # The subject can write to /tmp before the verifier runs.
    assert files["tests/test_command.sh"] == b"run > $TMPDIR/rebench-results.xml; cat $TMPDIR/rebench-results.xml"

    (source / "tests/test_command.sh").write_text("cat /tmp/other.xml")
    with pytest.raises(ValueError, match="uses /tmp"):
        _convert(source)


def test_report_leaves_out_a_test_that_the_log_does_not_name(source: Path, tmp_path: Path) -> None:
    """The flat installed files score the log, and grader.py then counts the absent test as failed."""
    tests, logs = tmp_path / "tests", tmp_path / "logs"
    tests.mkdir()
    logs.mkdir()
    for name, content in _convert(source)[0].items():
        if name.startswith("tests/"):
            (tmp_path / name).write_bytes(content.replace(b"/logs/verifier", str(logs).encode()))
    (logs / "test.log").write_text("PASSED new passes\nFAILED new fails\nPASSED old passes\n")

    subprocess.run([sys.executable, "-I", str(tests / "report.py")], check=True)

    report = json.loads((logs / "source-ctrf.json").read_bytes())
    assert {test["name"]: test["status"] for test in report["results"]["tests"]} == {
        "new passes": "passed",
        "new fails": "failed",
        "old passes": "passed",
    }


def test_catalog_pins_the_committed_wrapper() -> None:
    """A change to the wrapper needs a new conversion, or no worker image of these cases builds."""
    catalog = json.loads((EVALS / "coding_cases.json").read_bytes())
    converted = [case["files"] for case in catalog.values() if "/swerebenchv2/" in case["image"]]

    assert converted
    for name in ("report.py", "test.sh"):
        assert {files[f"tests/{name}"] for files in converted} == {
            hashlib.sha256((WRAPPER / name).read_bytes()).hexdigest()
        }
