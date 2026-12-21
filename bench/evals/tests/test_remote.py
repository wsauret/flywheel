"""Exercise the boundary between the controller and the suite baked into a worker image."""

import json
from dataclasses import replace
from pathlib import Path

import pytest
from test_cli import Project
from test_fargate import CONFIG, FakeAws

from paired_evals import Case, EvalsError, Grader, Metric, Observation, Suite, Treatment, Trial, immutable_reference
from paired_evals.cli import main
from paired_evals.compare import compare_run
from paired_evals.remote import execute_request, trial_request

pytest_plugins = ("test_fargate",)


def test_worker_checks_the_baked_suite_before_running(tmp_path: Path) -> None:
    """A stale version, case or target must never run a different experiment under the same trial key."""
    calls: list[Trial] = []

    async def run(trial: Trial) -> Observation:
        calls.append(trial)
        (trial.artifacts / "output").write_text(str(trial.repeat))
        return Observation({"answer": 42}, billed_usd=0)

    case = Case("test", "1", {"question": "local fixture"})
    suite = Suite(
        "test",
        "1",
        [case],
        run,
        Grader("1", [Metric("answer", "higher")], "answer", lambda *_: {"answer": 42}),
        resolve=immutable_reference,
    )
    trial = Trial(case, "candidate", Treatment("ref", {}, "ref"), 2, tmp_path)
    request = trial_request(suite, trial)
    for stale in (
        replace(suite, version="2"),
        replace(suite, cases=[replace(case, input=None)]),
        replace(suite, resolve=lambda *_: "new reference"),
        replace(suite, local_only=True),
    ):
        with pytest.raises(EvalsError):
            execute_request(stale, request, tmp_path)
    assert calls == []
    result = execute_request(suite, request, tmp_path)
    assert calls == [trial]
    assert (tmp_path / "output").read_text() == "2"
    assert result["data"] == {"answer": 42}
    assert result["billed_usd"] == 0 and result["equivalent_usd"] is None
    assert result["wall_s"] is None


def test_resume_launches_only_the_failed_worker(tmp_path: Path, aws: FakeAws, monkeypatch: pytest.MonkeyPatch) -> None:
    """Drive Inspect, ECS commands and worker execution with the SDK intercepted before network I/O."""
    project = Project(tmp_path)
    project.configure(fail=["a:candidate:1"])
    monkeypatch.setenv("PAIRED_EVALS_SUITE", str(project.suite))
    cloud = tmp_path / "cloud.json"
    cloud.write_text(CONFIG.to_json())
    directory = str(project.run_dir)

    def worker(command: list[str]) -> int:
        try:
            return main(command)
        except RuntimeError:
            return 1

    aws.container = worker
    args = [
        "run", str(project.suite), "--baseline", "a", "--candidate", "b", "--cases", "a",
        "--baseline-set", "m=2", "--candidate-set", "m=3", "--run-dir", directory, "--cloud", str(cloud), "--execute",
    ]  # fmt: skip
    assert main(args) == 2
    assert len(aws.operations("RunTask")) == 2
    assert list(compare_run(project.run_dir)["coverage"]["failed"]) == ["a:candidate:1"]
    project.configure()
    assert main(["resume", directory, "--execute"]) == 0
    report = compare_run(project.run_dir)
    assert report["verdict"] == "improved" and report["cost"]["wall_s"]["candidate"]["total"] is None
    assert len(aws.operations("RunTask")) == 3
    assert sorted(project.calls()) == ["a:baseline:1", "a:candidate:1", "a:candidate:1"]


def test_cloud_plan_is_offline_and_honors_suite_isolation(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    """Plan a full fan-out without credentials and reject cloud dispatch for a local suite."""
    suite = tmp_path / "portable.py"
    suite.write_text(
        "from paired_evals import Case, Grader, Metric, Suite, immutable_reference\n"
        "async def run(trial): raise AssertionError('unexpected execution')\n"
        "suite = Suite('portable', '1', [Case('a', '1')], run, "
        "Grader('1', [Metric('m','higher')], 'm', lambda *_: {'m': 1}), resolve=immutable_reference)\n"
    )
    config = tmp_path / "cloud.json"
    config.write_text(
        json.dumps(
            {
                "region": "us-east-1",
                "cluster": "evals",
                "task_definition": "worker:3",
                "container": "worker",
                "subnets": ["subnet-a"],
                "security_groups": ["sg-a"],
                "assign_public_ip": False,
                "bucket": "example-bucket",
                "prefix": "tests",
            }
        )
    )
    run_dir = tmp_path / "run"
    args = [
        "--cloud",
        str(config),
        "--baseline",
        "a",
        "--candidate",
        "b",
        "--run-dir",
        str(run_dir),
        "--repeats",
        "30",
    ]
    assert main(["run", str(suite), *args]) == 0
    output = capsys.readouterr().out
    assert "60 trials" in output and "concurrency 60" in output and "worker:3" in output
    local = tmp_path / "local.py"
    local.write_text(suite.read_text().rstrip()[:-1] + ", local_only=True)\n")
    assert main(["run", str(local), *args, "--execute"]) == 1
    assert "local" in capsys.readouterr().err
    assert not run_dir.exists()
