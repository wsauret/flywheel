"""Tests of the ``evals`` command through its console script, with real Inspect AI and no network."""

import asyncio
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from zipfile import ZipFile

import pytest
from filelock import FileLock
from inspect_ai.log import read_eval_log, write_eval_log

from paired_evals.cli import main
from paired_evals.execute import run_trial
from paired_evals.planning import build_plan, create_run, load_suite, treatment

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


@pytest.mark.integration
def test_dry_run_is_deterministic_and_spends_nothing(project: Project) -> None:
    """A run without --execute prints the same plan every time and runs and writes nothing."""
    project.configure(report_mode="write")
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
    project.configure(cloud=True)
    refused = project.run()
    assert refused.returncode == 1 and "mode refused for change" in refused.stderr
    assert not project.run_dir.exists()


@pytest.mark.integration
@pytest.mark.parametrize("hold", [{"retry_after_s": None, "quota": True}, {"retry_after_s": 86400}])
def test_account_hold_leaves_gaps_until_resume(project: Project, hold: dict) -> None:
    """An exhausted account skips queued work across arms until the person resumes."""
    project.configure(refusals={"a:baseline:1": [hold]})
    options = ["--cases", "a,b", "--repeats", "1", "--concurrency", "1", "--execute"]
    assert project.run(*options).returncode == 2
    assert project.calls() == ["a:baseline:1"]
    assert project.report()["coverage"]["measured"] == 0
    assert project.evals("resume", str(project.run_dir), "--execute").returncode == 0
    assert (project.run_dir / "setup.log").read_text() == "a,b main,change 1 False\n" * 2
    assert len(project.calls()) == 5
    billed = project.report()["cost"]["billed_usd"]
    assert billed["baseline"]["known"] == 1 and billed["candidate"]["total"] == 0


def test_waiting_retry_yields_the_slot_to_another_account(project: Project) -> None:
    """A provider delay blocks only its own account, and retries retain the rejected attempt's files."""
    project.configure(report_mode="write", refusals={"a:baseline:1": [{"retry_after_s": 0.2}]})
    result = project.run(
        "--cases", "a", "--repeats", "1", "--concurrency", "1", "--candidate-set", "account=other", "--execute"
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert project.calls() == ["a:baseline:1", "a:candidate:1", "a:baseline:1"]
    folder = project.run_dir / "trials" / "a" / "baseline" / "1"
    assert (folder / "attempt-1" / "diagnostic.txt").read_text() == "refused"
    assert (folder / "attempt-2" / "output.txt").read_text() == "2"
    cost = project.report()["cost"]
    assert cost["billed_usd"]["baseline"]["total"] is None and cost["billed_usd"]["candidate"]["total"] == 0
    assert cost["equivalent_usd"]["pairs"] == 0
    assert cost["runner_s"]["baseline"]["total"] >= 0.2
    index = json.loads(agent_index(result).read_text())
    assert index["measured"]["a:baseline:1"]["refusals"] == [{"kind": "throttled", "retry_after_s": 0.2}]


def test_setup_instance_is_local_to_each_invocation(project: Project, monkeypatch: pytest.MonkeyPatch) -> None:
    """A fresh prepared runner reaches each solver without serializing credentials into Inspect logs."""
    project.configure(prepared=True, fail=["a:candidate:1"])
    directory = str(project.run_dir)
    args = [
        "run", str(project.suite), "--baseline", "a", "--candidate", "b", "--cases", "a",
        "--set", "m=3", "--run-dir", directory, "--execute",
    ]  # fmt: skip
    monkeypatch.setenv("FIXTURE_CREDENTIAL", "private-fixture-first")
    assert main(args) == 2
    assert sorted(project.calls()) == ["a:baseline:1", "a:candidate:1"]
    project.configure(prepared=True)
    monkeypatch.setenv("FIXTURE_CREDENTIAL", "private-fixture-second")
    assert main(["resume", directory, "--execute"]) == 0
    assert project.calls()[2:] == ["a:candidate:1"]
    assert main(["resume", directory, "--execute"]) == 0
    assert (project.run_dir / "pending.log").read_text().splitlines() == ["baseline,candidate", "candidate"]
    assert (project.run_dir / "setup.log").read_text().splitlines() == ["a a,b 1 False"] * 2
    assert len(project.logs()) == 2
    for path in project.logs():
        with ZipFile(path) as log:
            assert all(b"private-fixture-" not in log.read(name) for name in log.namelist())


@pytest.mark.integration
@pytest.mark.parametrize("remove_log", [False, True])
def test_resume_recovers_a_measured_failure_missing_from_inspect(project: Project, remove_log: bool) -> None:
    """Recover the controller's first outcome, not the partial evidence of the failed launch."""
    baseline, candidate = "a:baseline:1", "a:candidate:1"
    project.configure(product_fail=[baseline], fail=[candidate])
    first = project.run("--cases", "a", "--repeats", "1", "--baseline-set", "m=3", "--execute")
    assert first.returncode == 2 and project.report()["coverage"]["measured"] == 1
    [path] = project.logs()
    if remove_log:
        path.unlink()
    else:
        log = read_eval_log(str(path))
        assert log.samples is not None
        log.samples = [sample for sample in log.samples if sample.metadata["arm"] != "baseline"]
        write_eval_log(log, str(path))

    project.configure()
    dry = project.evals("resume", str(project.run_dir))
    assert dry.returncode == 0 and f"1 of 2 trials would run: {candidate}" in dry.stdout
    resumed = project.evals("resume", str(project.run_dir), "--execute")
    assert resumed.returncode == 0 and "Verdict: improved" in resumed.stdout
    assert sorted(project.calls()[:2]) == [baseline, candidate]
    assert project.calls()[2:] == [candidate]
    assert (project.run_dir / "pending.log").read_text().splitlines() == ["baseline,candidate", "candidate"]
    report = project.report()
    assert metric(report, "correct")["per_case"]["a"] == {"baseline": [0.0], "candidate": [1.0]}
    assert report["cost"]["billed_usd"]["baseline"] == {"total": 0.0, "known": 1, "of": 1}
    assert report["cost"]["billed_usd"]["candidate"]["known"] == 0
    if remove_log:
        [path] = project.logs()
        path.unlink()
        finished = project.evals("resume", str(project.run_dir), "--execute")
        assert finished.returncode == 0 and "Verdict: improved" in finished.stdout
        assert project.calls()[2:] == [candidate]
        assert (project.run_dir / "pending.log").read_text().splitlines() == ["baseline,candidate", "candidate"]


@pytest.mark.integration
def test_resume_refuses_a_completion_bound_to_other_evidence(project: Project) -> None:
    """An intact completion for another trial or changed artifacts cannot settle a missing row."""
    assert project.run("--cases", "a", "--repeats", "1", "--execute").returncode == 0
    [path] = project.logs()
    path.unlink()
    completions = project.run_dir / "completions" / "a"
    baseline = completions / "baseline" / "1.json"
    saved = baseline.read_bytes()
    shutil.copyfile(completions / "candidate" / "1.json", baseline)
    refused = project.evals("resume", str(project.run_dir), "--execute")
    assert refused.returncode == 1 and "saved completion changed for a:baseline:1" in refused.stderr

    baseline.write_bytes(saved)
    (project.run_dir / "trials" / "a" / "baseline" / "1" / "attempt-1" / "output.txt").write_text("incomplete")
    refused = project.evals("resume", str(project.run_dir), "--execute")
    assert refused.returncode == 1 and "saved artifacts changed for a:baseline:1" in refused.stderr
    assert sorted(project.calls()) == ["a:baseline:1", "a:candidate:1"]
    assert not project.logs()
    assert (project.run_dir / "pending.log").read_text().splitlines() == ["baseline,candidate"]


def test_local_runner_saves_completion_before_returning(project: Project) -> None:
    """A returned observation survives even when Inspect never received the record."""
    project.configure(product_fail=["a:baseline:1"])
    suite = load_suite(project.suite)
    plan = build_plan(project.suite, {"baseline": ("main", {"m": "3"}), "candidate": ("change", {"m": "3"})}, ["a"], 1)
    create_run(project.run_dir, plan)
    record = asyncio.run(run_trial(suite, treatment(plan, "baseline"), suite.cases[0], "baseline", 1, project.run_dir))
    assert record["observation"] == {"output": 0}
    assert not project.logs()

    project.configure()
    resumed = project.evals("resume", str(project.run_dir), "--execute")
    assert resumed.returncode == 0 and "Verdict: improved" in resumed.stdout
    assert project.calls() == ["a:baseline:1", "a:candidate:1"]
    assert (project.run_dir / "pending.log").read_text().splitlines() == ["candidate"]


def test_serial_suite_caps_concurrency(project: Project) -> None:
    """A serial local-only suite runs one trial at a time by default and refuses a higher concurrency."""
    project.configure(serial=True)
    planned = project.run()
    assert "concurrency 1, local only" in planned.stdout
    refused = project.run("--concurrency", "4")
    assert refused.returncode == 1 and "at most 1 concurrent trials" in refused.stderr


@pytest.mark.integration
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


@pytest.mark.integration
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
    assert report["cost"]["billed_usd"]["candidate"]["total"] is None
    assert report["cost"]["runner_s"]["baseline"]["known"] == 4
    attempts = sorted(path.name for path in (project.run_dir / "trials" / "b" / "candidate" / "2").iterdir())
    assert attempts == ["attempt-1", "attempt-2", "attempt-3"]
    assert len(project.logs()) == 3


@pytest.mark.integration
def test_changed_inputs_are_refused_without_running(project: Project) -> None:
    """A resume or a grade refuses changed case content, and a resume refuses a changed suite version."""
    project.suite.write_text(
        project.suite.read_text() + "\nfrom dataclasses import replace\n"
        "suite = replace(suite, resolve=lambda *_: CONFIG.get('identity', True), "
        "balance_pair_order=CONFIG.get('balance_pair_order', False))\n"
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
    project.configure(balance_pair_order=True)
    refused = project.evals("resume", str(project.run_dir))
    assert refused.returncode == 1 and "run identity changed (suite)" in refused.stderr
    assert len(project.calls()) == TRIALS and len(project.logs()) == 1


@pytest.mark.integration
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


@pytest.mark.integration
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


def agent_index(result: subprocess.CompletedProcess[str]) -> Path:
    """Return the agent index that the command published."""
    [path] = [
        line.removeprefix("Agent report: ") for line in result.stdout.splitlines() if line.startswith("Agent report: ")
    ]
    return Path(path)


@pytest.mark.integration
def test_agent_report_follows_the_exact_grade_through_recovery(project: Project) -> None:
    """Publish partial and settled evidence, never attaching an earlier failure detail to the new result."""
    failed = "a:candidate:1"
    project.configure(report_mode="write", fail=[failed])
    first = project.run("--cases", "a", "--repeats", "1", "--execute")
    assert first.returncode == 2, first.stderr
    partial = agent_index(first)
    index = json.loads(partial.read_text())
    assert index["verdict"] == "no verdict" and index["failed"] == [failed]
    assert index["history"] == [{failed: "fixture_error"}]
    assert index["graded"] == ["a:baseline:1"]
    assert set(index["measured"]) == {"a:baseline:1"}
    baseline = index["measured"]["a:baseline:1"]
    assert baseline["identity"] and baseline["record"]["observation"] == {"output": 2}
    assert json.loads((partial.parent / "details/a-candidate-1.json").read_text()) == {"key": failed}
    assert "injected infrastructure failure" not in partial.read_text()

    repeated = project.evals("resume", str(project.run_dir), "--execute")
    assert repeated.returncode == 2 and "Kept existing grade" in repeated.stdout
    later_partial = agent_index(repeated)
    assert later_partial != partial
    later = json.loads(later_partial.read_text())
    assert later["observations"] == index["observations"]
    assert later["history"] == [{failed: "fixture_error"}, {failed: "fixture_error"}]

    project.configure(report_mode="write")
    reports = project.run_dir / "reports"
    before = set(reports.rglob("*"))
    assert project.evals("resume", str(project.run_dir)).returncode == 0
    compared = project.report()
    assert compared["verdict"] == "no verdict"
    assert all("failure_reasons" not in attempt for attempt in compared["attempts"])
    assert set(reports.rglob("*")) == before

    resumed = project.evals("resume", str(project.run_dir), "--execute")
    assert resumed.returncode == 0, resumed.stderr
    settled = agent_index(resumed)
    assert settled != partial
    recovered = json.loads(settled.read_text())
    assert recovered["verdict"] == "improved" and recovered["failed"] == []
    assert recovered["history"] == [{failed: "fixture_error"}, {failed: "fixture_error"}, {}]
    assert recovered["measured"]["a:baseline:1"] == baseline
    assert recovered["observations"] != index["observations"]
    assert list((settled.parent / "details").iterdir()) == []
    assert json.loads(partial.read_text()) == index
    assert agent_index(project.evals("grade", str(project.run_dir))) == settled

    project.configure(report_mode="write", grader="g2", broken="a")
    regraded = project.evals("grade", str(project.run_dir))
    assert regraded.returncode == 0 and "Wrote grade" in regraded.stdout
    regraded_index = json.loads(agent_index(regraded).read_text())
    assert regraded_index["observations"] == recovered["observations"] and regraded_index["grader"] == "g2"
    assert regraded_index["ungraded"] == ["a:baseline:1", failed] and regraded_index["verdict"] == "no verdict"
    assert len(project.calls()) == 4


@pytest.mark.integration
def test_agent_report_failure_keeps_grade_and_exit_status(project: Project) -> None:
    """Discard the partial publication, with no raw reporter error or lost grade."""
    project.configure(report_mode="fail")
    result = project.run("--cases", "a", "--repeats", "1", "--execute")
    assert result.returncode == 0, result.stderr
    assert "Wrote grade" in result.stdout and "Verdict: improved" in result.stdout
    assert "Agent report: " not in result.stdout and "Agent report not written" in result.stderr
    assert "sensitive reporter error text" not in result.stdout + result.stderr
    assert not list((project.run_dir / "reports").iterdir())
    assert project.report()["verdict"] == "improved"

    project.configure(report_mode="write")
    repaired = project.evals("grade", str(project.run_dir))
    assert repaired.returncode == 0 and "Kept existing grade" in repaired.stdout
    index = agent_index(repaired)
    assert index.is_file() and len(project.calls()) == 2

    project.configure(report_mode="fail")
    failed = project.evals("grade", str(project.run_dir))
    assert failed.returncode == 0 and "Kept existing grade" in failed.stdout
    assert "Agent report: " not in failed.stdout and "Agent report not written" in failed.stderr
    assert list(index.parent.parent.iterdir()) == [index.parent]
