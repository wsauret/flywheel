"""Exercise the boundary between the controller and the suite baked into a worker image."""

import json
from dataclasses import replace
from pathlib import Path
from zipfile import ZipFile

import pytest
from inspect_ai.log import read_eval_log
from test_cli import Project
from test_fargate import AUTH_MARKER, AUTH_PREFIX, AUTH_SECRET, CONFIG, FakeAws

from paired_evals import Case, EvalsError, Grader, Metric, Observation, Suite, Treatment, Trial, immutable_reference
from paired_evals.cli import main
from paired_evals.compare import compare_run
from paired_evals.planning import load_suite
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

    pinned = replace(trial, treatment=Treatment("branch", {}, {"revision": "commit"}))
    assert "commit" not in json.dumps(trial_request(suite, pinned))
    portable = replace(suite, resolve_worker=lambda ref, settings, identity: identity)
    request = trial_request(portable, pinned)
    with pytest.raises(EvalsError, match="treatment"):
        execute_request(replace(portable, resolve_worker=lambda *_: {"revision": "different"}), request, tmp_path)
    execute_request(portable, request, tmp_path)
    assert calls == [trial, pinned]


@pytest.mark.parametrize("with_auth", [False, True])
def test_resume_launches_only_the_failed_worker(
    tmp_path: Path, aws: FakeAws, monkeypatch: pytest.MonkeyPatch, with_auth: bool
) -> None:
    """Drive Inspect, ECS commands and worker execution with the SDK intercepted before network I/O."""
    project = Project(tmp_path)
    project.configure(fail=["a:candidate:1"], refusals={"a:baseline:1": [{"retry_after_s": 0}]}, cloud=True)
    monkeypatch.setenv("PAIRED_EVALS_SUITE", str(project.suite))
    monkeypatch.setenv("FLYWHEEL_AUTH_SNAPSHOT", "legacy-snapshot")
    cloud = tmp_path / "cloud.json"
    cloud.write_text(replace(CONFIG, auth_parameter_prefix=AUTH_PREFIX if with_auth else None).to_json())
    directory = str(project.run_dir)
    exports = tmp_path / "exports.log"
    with project.suite.open("a") as fixture:
        fixture.write(
            "\nfrom dataclasses import replace\n"
            "from paired_evals.cloud_auth import worker_snapshot\n"
            "def export(trial):\n"
            f"    with open({str(exports)!r}, 'a') as log:\n"
            "        log.write(trial.arm + '\\n')\n"
            f"    return {AUTH_SECRET!r}\n"
            "original = suite.run\n"
            "async def with_snapshot(trial):\n"
            f"    assert worker_snapshot() == {AUTH_SECRET if with_auth else b'legacy-snapshot'!r}\n"
            "    return await original(trial)\n"
            "suite = replace(suite, cloud_auth=export, run=with_snapshot)\n"
        )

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
    assert main(args[:-1]) == 0
    assert not exports.exists() and not aws.parameter_calls
    assert main(args) == 2
    assert len(aws.operations("RunTask")) == 3
    assert (project.run_dir / "setup.log").read_text() == "a a,b 1 True\n"
    [refusal] = [key for key in aws.objects if key.endswith("/refusal.json")]
    refused = json.loads(aws.objects[refusal])
    [artifact] = refused.pop("artifacts")
    assert refused == {"kind": "throttled", "retry_after_s": 0} and artifact["path"] == "diagnostic.txt"
    assert (project.run_dir / "trials/a/baseline/1/attempt-1/diagnostic.txt").is_file()
    assert refusal.replace("refusal.json", "result.json") not in aws.objects
    samples = read_eval_log(str(project.logs()[0])).samples or []
    [baseline] = [sample for sample in samples if sample.metadata["arm"] == "baseline"]
    assert baseline.store["paired_evals.refusals"] == [{"kind": "throttled", "retry_after_s": 0}]
    assert list(compare_run(project.run_dir)["coverage"]["failed"]) == ["a:candidate:1"]
    project.configure(cloud=False)
    assert main(["resume", directory]) == 1
    assert main(["resume", directory, "--execute"]) == 1
    project.configure(cloud=True)
    assert main(["resume", directory, "--execute"]) == 0
    report = compare_run(project.run_dir)
    assert report["verdict"] == "improved" and report["cost"]["wall_s"]["candidate"]["total"] is None
    assert len(aws.operations("RunTask")) == 4
    assert sorted(project.calls()) == ["a:baseline:1", "a:baseline:1", "a:candidate:1", "a:candidate:1"]
    assert main(["resume", directory, "--execute"]) == 0
    assert (project.run_dir / "setup.log").read_text() == "a a,b 1 True\n" * 2
    assert (project.run_dir / "pending.log").read_text().splitlines() == ["baseline,candidate", "candidate"]
    if with_auth:
        assert sorted(exports.read_text().splitlines()) == ["baseline", "baseline", "candidate", "candidate"]
        names = [params["Name"] for operation, params in aws.parameter_calls if operation == "PutParameter"]
        assert len(set(names)) == 4
        assert not aws.parameters
        for path in project.logs():
            with ZipFile(path) as log:
                assert all(AUTH_MARKER not in log.read(name) for name in log.namelist())
    else:
        assert not exports.exists() and not aws.parameter_calls


def test_cloud_plan_is_offline_and_honors_suite_isolation(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    """Plan a full fan-out without credentials and reject cloud dispatch for a local suite."""
    suite = tmp_path / "portable.py"
    suite.write_text(
        "from dataclasses import replace\n"
        "from paired_evals import Case, Grader, Metric, Suite, immutable_reference\n"
        "async def run(trial): raise AssertionError('unexpected execution')\n"
        # Existing suites can pass historical_cases as the last positional argument.
        "suite = Suite('portable', '1', [Case('a', '1')], run, "
        "Grader('1', [Metric('m','higher')], 'm', lambda *_: {'m': 1}), immutable_reference, "
        "False, None, None, None, None, None, None, False, None, False, None, None, None, None, None, "
        "[Case('a', '0')])\n"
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
    assert load_suite(suite).historical_cases == [Case("a", "0")]
    output = capsys.readouterr().out
    assert "60 trials" in output and "concurrency 60" in output and "worker:3" in output
    own_workers = tmp_path / "own_workers.py"
    own_workers.write_text(suite.read_text() + "suite = replace(suite, case_workers=True)\n")
    assert main(["run", str(own_workers), *args, "--execute"]) == 1
    assert "no task definition for: a" in capsys.readouterr().err
    config.write_text(json.dumps(json.loads(config.read_text()) | {"case_task_definitions": {"a": "worker-a:4"}}))
    assert main(["run", str(own_workers), *args]) == 0
    assert "worker-a:4" in capsys.readouterr().out
    local = tmp_path / "local.py"
    local.write_text(suite.read_text() + "suite = replace(suite, local_only=True)\n")
    assert main(["run", str(local), *args, "--execute"]) == 1
    assert "local" in capsys.readouterr().err
    assert not run_dir.exists()
