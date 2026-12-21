"""Tests of the ``evals`` command through its console script, with real Inspect AI and no network."""

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from filelock import FileLock

EVALS = shutil.which("evals", path=Path(sys.executable).parent)
FIXTURE = Path(__file__).with_name("fixture_suite.py")
CASES = [
    {"id": "a", "version": "1", "input": {"x": 1, "expected": 3}},
    {"id": "b", "version": "1", "input": {"x": 2, "expected": 6}},
    {"id": "c", "version": "1", "input": {"x": 3, "expected": 9}},
]
TRIALS = 12


class Project:
    """A copy of the fixture suite with its own config, call log, and run directory."""

    def __init__(self, root: Path) -> None:
        """Copies the fixture suite into ``root`` with the default config."""
        self.root = root
        self.suite = root / "suite.py"
        self.run_dir = root / "runs" / "first"
        shutil.copy(FIXTURE, self.suite)
        self.configure()

    def configure(self, **changes: object) -> None:
        """Writes the config with ``changes`` over the defaults."""
        config = {"version": "s1", "grader": "g1", "tolerance": 0, "cases": CASES} | changes
        (self.root / "config.json").write_text(json.dumps(config))

    def calls(self) -> list[str]:
        """Returns the trial keys that the runner started, in order."""
        path = self.root / "calls.log"
        return path.read_text().split() if path.exists() else []

    def evals(self, *args: str) -> subprocess.CompletedProcess[str]:
        """Runs the command in the project directory."""
        assert EVALS, "the evals console script is not installed"
        return subprocess.run([EVALS, *args], cwd=self.root, capture_output=True, text=True, timeout=300)

    def run(self, *extra: str) -> subprocess.CompletedProcess[str]:
        """Plans the default run: m=2 against m=3 over every case, two repeats."""
        return self.evals(
            "run", str(self.suite), "--baseline", "main", "--candidate", "change",
            "--baseline-set", "m=2", "--candidate-set", "m=3", "--repeats", "2", "--run-dir", str(self.run_dir), *extra,
        )  # fmt: skip

    def report(self, *extra: str) -> dict:
        """Returns the comparison report as JSON."""
        return json.loads(self.evals("compare", str(self.run_dir), "--json", *extra).stdout)

    def logs(self) -> list[Path]:
        """Returns the Inspect logs of the run."""
        return sorted((self.run_dir / "logs").glob("*.eval"))


@pytest.fixture
def project(tmp_path: Path) -> Project:
    """Returns a fresh project."""
    return Project(tmp_path)


def metric(report: dict, name: str) -> dict:
    """Returns the summary of one metric of a report."""
    return next(summary for summary in report["metrics"] if summary["name"] == name)


def test_dry_run_is_deterministic_and_spends_nothing(project: Project) -> None:
    """A run without --execute prints the same plan every time and runs and writes nothing."""
    first, second = project.run(), project.run()
    assert first.returncode == 0, first.stderr
    assert first.stdout == second.stdout
    assert f"{TRIALS} trials (2 repeats)" in first.stdout
    assert "Dry run: nothing ran" in first.stdout
    assert not project.run_dir.exists()
    assert project.calls() == []

    selected = project.run("--cases", "b")
    assert "4 trials" in selected.stdout and "b@1" in selected.stdout and "a@1" not in selected.stdout
    unknown = project.run("--cases", "zzz")
    assert unknown.returncode == 1 and "unknown cases: zzz" in unknown.stderr


def test_serial_suite_caps_concurrency(project: Project) -> None:
    """A serial local-only suite runs one trial at a time by default and refuses a higher concurrency."""
    project.configure(serial=True)
    planned = project.run()
    assert "concurrency 1, local only" in planned.stdout
    refused = project.run("--concurrency", "4")
    assert refused.returncode == 1 and "at most 1 concurrent trials" in refused.stderr


def test_complete_run_compares_both_sides(project: Project) -> None:
    """A complete run grades every trial, keeps measured zeros and unknown values apart, and has a verdict."""
    result = project.run("--execute")
    assert result.returncode == 0, result.stdout + result.stderr
    assert "Verdict: improved" in result.stdout
    assert "improved (3): a, b, c" in result.stdout
    assert "baseline: main" in result.stdout and "candidate: change" in result.stdout
    assert (project.run_dir / ".gitignore").read_text().strip() == "*"
    assert sorted(project.calls()) == sorted(
        f"{case}:{arm}:{repeat}" for case in "abc" for arm in ("baseline", "candidate") for repeat in (1, 2)
    )
    report = project.report()
    assert report["coverage"]["measured"] == TRIALS
    correct = metric(report, "correct")
    assert (correct["baseline"], correct["candidate"], correct["change"], correct["paired_cases"]) == (0.0, 1.0, 1.0, 3)
    assert report["primary"]["wins"] == ["a", "b", "c"] and report["primary"]["losses"] == []
    miss = metric(report, "miss")
    assert (miss["baseline"], miss["candidate"]) == (2.0, 0.0)
    bonus = metric(report, "bonus")
    assert bonus["per_case"]["a"] == {"baseline": [None, None], "candidate": [None, None]}
    assert (bonus["baseline"], bonus["paired_cases"], bonus["unknown_values"]) == (
        1.0,
        1,
        {"baseline": 4, "candidate": 4},
    )
    billed, equivalent = report["cost"]["billed_usd"], report["cost"]["equivalent_usd"]
    assert billed["baseline"] == {"total": 0.0, "known": 6, "of": 6}
    assert equivalent["baseline"] == {"total": None, "subtotal": 1.0, "known": 4, "of": 6}
    assert equivalent["change"] is None and equivalent["paired_change"] == 0.0 and equivalent["pairs"] == 4
    assert report["cost"]["wall_s"]["candidate"]["total"] is None
    assert report["cost"]["runner_s"]["candidate"]["known"] == 6
    assert project.run("--execute").returncode == 1, "a second run into the same directory must be refused"
    assert project.run().returncode == 1
    next(project.run_dir.rglob("output.txt")).write_text("changed")
    for command in ("grade", "compare"):
        refused = project.evals(command, str(project.run_dir))
        assert refused.returncode == 1 and "artifacts changed" in refused.stderr


def test_lower_primary_reports_regressed_and_tied_cases(project: Project) -> None:
    """A larger error is a regression, even when the candidate matches the baseline elsewhere."""
    cases = [CASES[0], {**CASES[1], "input": {"x": 2, "expected": 5}}, CASES[2]]
    project.configure(primary="miss", cases=cases)
    result = project.run("--baseline-set", "m=3", "--candidate-set", "m=2", "--execute")
    assert result.returncode == 0 and "Verdict: regressed" in result.stdout
    assert "regressed (2): a, c" in result.stdout and "unchanged (1): b" in result.stdout
    assert project.report()["primary"]["losses"] == ["a", "c"]


def test_failed_trials_block_the_verdict_and_resume_runs_only_them(project: Project) -> None:
    """Failed trials leave the comparison without a verdict; a resume reruns only them and keeps the evidence."""
    failing = ["b:candidate:2", "c:baseline:1", "c:baseline:2"]
    project.configure(fail=failing)
    first = project.run("--execute")
    assert first.returncode == 2
    assert "trials not measured: 3" in first.stdout and "Verdict: no verdict" in first.stdout
    report = project.report()
    assert sorted(report["coverage"]["failed"]) == sorted(failing)
    assert "injected infrastructure failure" in report["coverage"]["failed"]["b:candidate:2"]
    assert report["primary"]["unpaired"] == ["b", "c"] and report["primary"]["wins"] == ["a"]
    assert metric(report, "correct")["paired_cases"] == 1
    assert report["cost"]["billed_usd"]["candidate"] == {"total": None, "subtotal": 0.0, "known": 5, "of": 6}
    assert report["cost"]["billed_usd"]["pairs"] == 3
    with FileLock(project.run_dir / ".owner.lock"):
        busy = project.evals("resume", str(project.run_dir), "--execute")
        assert busy.returncode == 1 and "another process" in busy.stderr
    assert len(project.calls()) == TRIALS

    still_failing = project.evals("resume", str(project.run_dir), "--execute")
    assert still_failing.returncode == 2
    assert sorted(project.calls()[TRIALS:]) == sorted(failing)

    project.configure()
    dry = project.evals("resume", str(project.run_dir))
    assert dry.returncode == 0 and "3 of 12 trials would run" in dry.stdout
    resumed = project.evals("resume", str(project.run_dir), "--execute")
    assert resumed.returncode == 0, resumed.stdout + resumed.stderr
    assert sorted(project.calls()[TRIALS + 3 :]) == sorted(failing)
    assert "Verdict: improved" in resumed.stdout
    report = project.report()
    assert [sorted(attempt["failed"]) for attempt in report["attempts"]] == [sorted(failing), sorted(failing), []]
    attempts = sorted(path.name for path in (project.run_dir / "trials" / "b" / "candidate" / "2").iterdir())
    assert attempts == ["attempt-1", "attempt-2", "attempt-3"]
    assert len(project.logs()) == 3


def test_changed_inputs_are_refused_without_running(project: Project) -> None:
    """A resume or a grade refuses changed case content, and a resume refuses a changed suite version."""
    project.suite.write_text(
        project.suite.read_text() + "\nfrom dataclasses import replace\n"
        "suite = replace(suite, resolve=lambda *_: CONFIG.get('identity', True))\n"
    )
    project.configure(fail=["a:baseline:1"])
    assert project.run("--execute").returncode == 2
    changed = [CASES[0], {**CASES[1], "input": {"x": 2, "expected": 7}}, CASES[2]]
    project.configure(cases=changed)
    for _ in range(2):
        refused = project.evals("resume", str(project.run_dir), "--execute")
        assert refused.returncode == 1 and "case content changed" in refused.stderr and ": b;" in refused.stderr
    graded = project.evals("grade", str(project.run_dir))
    assert graded.returncode == 1 and "case content changed" in graded.stderr

    project.configure(version="s2")
    refused = project.evals("resume", str(project.run_dir), "--execute")
    assert refused.returncode == 1 and "run identity changed (suite)" in refused.stderr
    project.configure(identity=1)
    refused = project.evals("resume", str(project.run_dir), "--execute")
    assert refused.returncode == 1 and "run identity changed (treatments)" in refused.stderr
    assert len(project.calls()) == TRIALS and len(project.logs()) == 1


def test_regrade_writes_a_new_grade_without_running(project: Project) -> None:
    """A changed grader grades the saved observations into a new file and leaves the earlier grade intact."""

    def set_version(version: str) -> None:
        project.suite.write_text(
            FIXTURE.read_text() + f'\nCONFIG["tolerance"] = 0 if "{version}" == "g1" else 2\n'
            f'from dataclasses import replace\nsuite = replace(suite, grader=replace(suite.grader, version="{version}"))\n'
        )
        os.utime(project.suite, (1000, 1000))

    set_version("g1")
    assert project.run("--execute").returncode == 0
    grades = project.run_dir / "grades"
    [first] = grades.iterdir()
    original = first.read_text()

    set_version("g2")
    regraded = project.evals("grade", str(project.run_dir))
    assert regraded.returncode == 0 and "Wrote grade" in regraded.stdout
    assert project.evals("grade", str(project.run_dir)).stdout.startswith("Kept existing grade")
    assert len(project.calls()) == TRIALS and len(list(grades.iterdir())) == 2 and first.read_text() == original
    assert metric(project.report(), "correct")["baseline"] == pytest.approx(2 / 3)
    assert metric(project.report("--grader", "g1"), "correct")["baseline"] == 0.0
    unknown = project.evals("compare", str(project.run_dir), "--grader", "g3")
    assert unknown.returncode == 1 and "available: g1, g2" in unknown.stderr
    set_version("g1")
    resumed = project.evals("resume", str(project.run_dir), "--execute")
    assert "Grader g1," in resumed.stdout and len(project.calls()) == TRIALS


def test_missing_grades_block_the_verdict(project: Project) -> None:
    """A grader error or an erased grade file leaves the comparison without a verdict."""
    assert project.run("--execute").returncode == 0
    project.configure(grader="g2", broken="c")
    assert project.evals("grade", str(project.run_dir)).returncode == 0
    broken = project.evals("compare", str(project.run_dir))
    assert broken.returncode == 2 and "measured trials without grades: 4" in broken.stdout
    report = project.report()
    assert "ValueError: this grader cannot read the case" in report["coverage"]["ungraded"]["c:baseline:1"]
    assert report["primary"]["unpaired"] == ["c"]
    project.configure(grader="g2")
    assert project.evals("grade", str(project.run_dir)).stdout.startswith("Wrote grade")
    assert project.evals("grade", str(project.run_dir)).stdout.startswith("Kept existing grade")
    assert project.report()["verdict"] == "improved" and len(project.calls()) == TRIALS

    for grade in (project.run_dir / "grades").iterdir():
        grade.unlink()
    erased = project.evals("compare", str(project.run_dir))
    assert erased.returncode == 2 and "no grade matches the current observations" in erased.stdout
