"""Exercise the coding suite through the normal paired-evals planning seam."""

import hashlib
import json
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path
from runpy import run_path

import anyio
import pytest
from inspect_ai.log import read_eval_log, write_eval_log
from test_fargate import CONFIG, FakeAws

from paired_evals import Arm, EvalsError, Treatment, Trial
from paired_evals.cli import main
from paired_evals.execute import RECORD, read_trials
from paired_evals.planning import build_plan, create_run, load_suite

SUITE = Path(__file__).parents[1] / "suites" / "coding.py"
CASES = {"scc-bounded-memory-spilling", "dasel-html-document-format", "textual-kitty-key-phases"}
pytest_plugins = ("test_fargate",)


@pytest.mark.parametrize("provider", ["chatgpt", "opencode_go"])
def test_plan_pins_three_coding_cases_without_credentials(monkeypatch: pytest.MonkeyPatch, provider: str) -> None:
    """A dry plan only resolves source and package inputs, not credentials or an image."""
    monkeypatch.delenv("FLYWHEEL_AUTH_SNAPSHOT", raising=False)
    settings = {"model": "synthetic-model", "effort": "medium", "auth_profile": "test", "provider": provider}
    plan = build_plan(SUITE, {"baseline": ("HEAD", settings), "candidate": ("HEAD", settings)}, None, 3)

    assert {case["id"] for case in plan["cases"]} == CASES
    assert all(len(case["input_sha256"]) == 64 for case in plan["cases"])
    assert plan["treatments"]["baseline"] == plan["treatments"]["candidate"]
    identity = plan["treatments"]["baseline"]["identity"]
    assert isinstance(identity, dict)
    assert isinstance(identity["revision"], str) and len(identity["revision"]) == 40
    assert identity["provider"] == provider
    assert plan["repeats"] == 3


@pytest.mark.parametrize("lane", ["coding", "guidance"])
def test_prompt_planning_shares_pin_work_only_within_the_pair(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, lane: str
) -> None:
    """Each fresh plan invokes the real compiler once, not once per arm or once per process."""
    path = SUITE.with_name(f"{lane}.py").resolve()
    load_suite.cache_clear()
    suite = load_suite(path)
    image = sys.modules[suite.resolve.__module__]._IMAGE
    compile_pin = image["prompt_identity"]
    digest_controller = image.get("controller_digest") if lane == "guidance" else None
    calls = []

    def pin(*args: str) -> dict:
        calls.append("pin")
        return compile_pin(*args)

    def controller(*args: tuple[str, ...]) -> str:
        calls.append("controller")
        assert digest_controller is not None
        return digest_controller(*args)

    monkeypatch.setitem(image, "prompt_identity", pin)
    if lane == "guidance":
        monkeypatch.setitem(image, "controller_digest", controller)
    delta = tmp_path / "rule.json"
    delta.write_text('{"target":"project-instructions","before":"","after":"Synthetic rule."}')
    monkeypatch.setenv("FLYWHEEL_PROMPT_TREATMENT_FILE", str(delta))
    settings = {
        "model": "synthetic",
        "auth_profile": "test",
        "provider": "opencode_go",
        "prompt_delta": hashlib.sha256(delta.read_bytes()).hexdigest(),
    }
    arms: dict[Arm, tuple[str, dict[str, str]]] = {"baseline": ("HEAD", settings), "candidate": ("HEAD", settings)}
    expected = ["pin", "controller"] if lane == "guidance" else ["pin"]
    build_plan(path, arms, None, 2)
    assert calls == expected
    build_plan(path, arms, None, 2)
    assert calls == expected + expected


def test_plan_refuses_different_models_before_dispatch() -> None:
    """A coding comparison may vary the revision, not the pinned model."""
    suite = load_suite(SUITE.resolve())
    settings = {"model": "gpt-6-luna", "auth_profile": "test"}
    other = {**settings, "model": "another-model"}
    baseline = Treatment("HEAD", settings, suite.resolve("HEAD", settings))
    candidate = Treatment("HEAD", other, suite.resolve("HEAD", other))
    assert suite.validate_plan is not None
    with pytest.raises(EvalsError, match="same model"):
        suite.validate_plan({"baseline": baseline, "candidate": candidate}, True)


@pytest.mark.parametrize(("name", "subject_seconds"), [("coding", 5400), ("guidance", 3600)])
def test_cloud_export_covers_handoff_and_subject(
    name: str, subject_seconds: int, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A worker that claims its parameter at the end of the handoff still has a full subject window."""
    suite = load_suite(SUITE.with_name(f"{name}.py").resolve())
    settings = {"model": "m", "auth_profile": "selected", "provider": "chatgpt"}
    treatment = Treatment("HEAD", settings, suite.resolve("HEAD", settings))
    trial = Trial(suite.cases[0], "baseline", treatment, 1, tmp_path)
    snapshot = b'{"profile":"benchmark","credentials":{"chatgpt":[{"credential":{"type":"oauth","access":"test"}}]}}'
    calls = []

    def export(args: list[str], **kwargs) -> subprocess.CompletedProcess:
        calls.append(args[-3:])
        return subprocess.CompletedProcess(args, 0, stdout=snapshot)

    monkeypatch.setattr(subprocess, "run", export)
    assert suite.cloud_auth and suite.cloud_auth(trial) == snapshot
    [(profile, provider, minimum)] = calls
    assert (profile, provider) == ("selected", "chatgpt")
    assert int(minimum) >= subject_seconds + 15 * 60


def test_coding_resume_refuses_changed_controller_input(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A change in the staged launch policy invalidates the saved plan before dispatch."""
    settings = {"model": "gpt-6-luna", "auth_profile": "test"}
    run = tmp_path / "drift"
    load_suite.cache_clear()
    create_run(run, build_plan(SUITE, {"baseline": ("HEAD", settings), "candidate": ("HEAD", settings)}, None, 1))
    changed = SUITE.resolve().parents[3] / "bench/chat-ab/campaign-policy.ts"
    read = Path.read_bytes
    monkeypatch.setattr(
        Path, "read_bytes", lambda p: read(p) + (b"\n// changed launch policy\n" if p == changed else b"")
    )

    assert main(["resume", str(run)]) == 1


def test_verifier_exports_only_bounded_verdict_evidence(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """The verifier's reports and unexpected fields never leave the worker."""
    worker = run_path(str(SUITE.with_name("coding_worker.py")))
    export = worker["_copy_reports"]
    report = tmp_path / "raw"
    report.mkdir()
    (report / "ctrf.json").write_text('{"tests":[{"name":"hidden case"}]}')
    (report / "run.log").write_text("hidden diagnostics")
    tests = tmp_path / "tests"
    tests.mkdir()
    (tests / "config.json").write_text('{"f2p_node_ids":["hidden case"],"p2p_node_ids":[]}')
    output = tmp_path / "export"
    output.mkdir()
    monkeypatch.setitem(export.__globals__, "_TESTS", tests)
    monkeypatch.setitem(export.__globals__, "_REPORTS", report)
    verdict = {"reward": 0, "f2p_passed": 0, "f2p_total": 1, "p2p_passed": 0, "p2p_total": 0, "apply_failed": 1}
    (report / "reward.json").write_text(json.dumps({**verdict, "details": "hidden case"}))

    export(output)

    assert sorted(path.name for path in output.iterdir()) == ["reward.json"]
    assert json.loads((output / "reward.json").read_bytes()) == verdict
    (output / "reward.json").unlink()
    (report / "reward.json").write_text(json.dumps({**verdict, "f2p_total": 2}))
    export(output)
    assert not list(output.iterdir())


def _record_subject(request: dict, output: Path, *, status: str = "completed") -> None:
    (output / "model.patch").write_text("a committed patch")
    (output / "lookup-events.jsonl").write_text('{"type":"tool.result.recorded"}\n')
    patch, lookup = [
        {"path": name, "sha256": hashlib.sha256((output / name).read_bytes()).hexdigest()}
        for name in ("model.patch", "lookup-events.jsonl")
    ]
    (output / "trial.json").write_text(
        json.dumps(
            {
                **request,
                "status": status,
                "wallSeconds": 10.0,
                "billedUsd": None,
                "estimatedUsd": 0.5,
                "childSessions": 1,
                "patch": patch,
                "lookupEvidence": lookup,
            }
        )
    )


@pytest.mark.parametrize(
    ("status", "exit_code", "expected"),
    [
        ("completed", 0, 1),
        ("timeout", 0, 0),
        ("timeout", None, 0),
        ("timeout", 125, 0),
        ("timeout-no-patch", None, 0),
        ("completed", 1, None),
        ("completed", 125, None),
    ],
)
def test_local_trial_grades_or_withholds_original_verdict(
    status: str,
    exit_code: int | None,
    expected: int | None,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Use distinct Docker phases and keep original scores separate from timeout and integrity policy."""
    load_suite.cache_clear()
    suite = load_suite(SUITE.resolve())
    settings = {"model": "gpt-6-luna", "effort": "medium", "auth_profile": "test"}
    treatment = Treatment("HEAD", settings, suite.resolve("HEAD", settings))
    output = tmp_path / "trials" / suite.cases[0].id / "candidate" / "1" / "attempt-1"
    output.mkdir(parents=True)
    trial = Trial(suite.cases[0], "candidate", treatment, 1, output)
    module = sys.modules[suite.resolve.__module__]
    snapshot = b'{"profile":"benchmark","credentials":{"chatgpt":[{"credential":{"type":"oauth","access":"dummy"}}]}}'
    monkeypatch.setattr(module._coding, "image", "local:coding")
    monkeypatch.setattr(module._coding, "profile", "test")
    launched: list[str] = []

    def auth(_repo: Path, profile: str, provider: str, minimum: str) -> bytes:
        assert (profile, provider) == ("test", "chatgpt")
        assert int(minimum) > 5400
        launched.append("export")
        return snapshot

    monkeypatch.setitem(module._WORKER, "auth", auth)

    async def docker(args: list[str], *, input: bytes = b"", check: bool) -> subprocess.CompletedProcess:
        if args[:2] == ["docker", "rm"]:
            return subprocess.CompletedProcess(args, 0)
        assert not check and args[:2] == ["docker", "run"]
        path = next(arg.split(",")[1].removeprefix("src=") for arg in args if "dst=/opt/controller/request.json" in arg)
        request = json.loads(Path(path).read_bytes())
        assert "dummy" not in str(args) and "dummy" not in str(request)
        assert args[-4:-1] == ["local:coding", "-I", "bench/evals/suites/coding.py"]
        phase = args[-1]
        launched.append(phase)
        if phase == "subject":
            assert input == snapshot and "--network" not in args
            _record_subject(request, output, status="timeout" if status == "timeout-no-patch" else status)
            if status == "timeout-no-patch":
                path = output / "trial.json"
                path.write_text(
                    json.dumps({**json.loads(path.read_bytes()), "patch": None, "patchCollection": "timeout"})
                )
                (output / "model.patch").unlink()
        else:
            assert phase == "verify" and input == b""
            assert args[args.index("--network") + 1] == "none"
            if exit_code == 125:
                return subprocess.CompletedProcess(args, 125)
            verifier = output / "verifier"
            verifier.mkdir()
            (verifier / "process.json").write_text(json.dumps({"exit": exit_code}))
            if exit_code == 0:
                (verifier / "reward.json").write_text(
                    '{"reward":1,"f2p_passed":2,"f2p_total":2,"p2p_passed":5,"p2p_total":5}'
                )
        return subprocess.CompletedProcess(args, 0)

    monkeypatch.setattr(anyio, "run_process", docker)
    if expected is None:
        with pytest.raises(EvalsError, match="did not produce a verdict|verifier setup failed"):
            anyio.run(suite.run, trial)
    else:
        observation = anyio.run(suite.run, trial)
        assert observation.wall_s == 10 and observation.billed_usd is None and observation.equivalent_usd == 0.5
        metrics = suite.grader.grade(trial.case, observation.data, output)
        assert metrics["passed"] == expected
        assert metrics["original_reward"] == (1 if exit_code == 0 else None)
        assert metrics["child_sessions"] == 1
        assert metrics["confirmed_solution_lookup"] is None
        if expected == 1:
            trial_hash = hashlib.sha256((output / "trial.json").read_bytes()).hexdigest()
            (tmp_path / "coding-reviews.json").write_text(
                json.dumps({trial_hash: {"confirmedSolutionLookup": True, "evidence": "event row 1"}})
            )
            reviewed = suite.grader.grade(trial.case, observation.data, output)
            assert reviewed["passed"] == 0 and reviewed["original_reward"] == 1
            assert reviewed["confirmed_solution_lookup"] == 1
        if status != "timeout-no-patch":
            (output / "model.patch").write_text("different bytes")
            with pytest.raises(EvalsError, match="invalid patch evidence"):
                suite.grader.grade(trial.case, observation.data, output)
    assert launched == (["export", "subject"] if status == "timeout-no-patch" else ["export", "subject", "verify"])


@pytest.fixture
def coding_cloud(
    aws: FakeAws,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    request: pytest.FixtureRequest,
) -> tuple[list[str], list[dict], Callable[..., None]]:
    """Run the real worker in memory, replacing just the installed image and Linux subprocesses."""
    worker = run_path(str(SUITE))
    installed = tmp_path / "image" / "controller"
    installed.mkdir(parents=True)
    source = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    (installed / "revisions.json").write_text(json.dumps([source]))
    (installed.parent / "treatments" / source).mkdir(parents=True)
    controller = worker["_controller"]()
    (installed / "controller.sha256").write_text(controller + "\n")
    options = []
    if getattr(request, "param", False):
        delta = tmp_path / "private-prompt.json"
        delta.write_text('{"target":"project-instructions","before":"","after":"Synthetic experimental rule."}')
        sha = hashlib.sha256(delta.read_bytes()).hexdigest()
        monkeypatch.setenv("FLYWHEEL_PROMPT_TREATMENT_FILE", str(delta))
        pin = worker["_IMAGE"]["prompt_identity"](source, sha)
        manifest = installed / "prompt-treatment" / "manifest.json"
        manifest.parent.mkdir()
        manifest.write_text(json.dumps({"revision": source, "pin": pin}))
        options = ["--set", f"prompt_delta={sha}"]
    worker["_efforts"]()
    scope = worker["_resolve_worker"].__globals__
    monkeypatch.setitem(scope, "_REPO", installed)
    monkeypatch.setattr("paired_evals.remote.load_suite", lambda _: worker["suite"])
    monkeypatch.setenv("PAIRED_EVALS_SUITE", str(installed / "bench/evals/suites/coding.py"))
    monkeypatch.setenv("CODING_WORKER", "1")
    snapshot = '{"profile":"benchmark","credentials":{"chatgpt":[{"credential":{"type":"oauth","access":"offline"}}]}}'
    monkeypatch.setenv("FLYWHEEL_AUTH_SNAPSHOT", snapshot)
    calls: list[dict] = []
    failures: dict[tuple[str, int], str] = {}

    def fail(arm: str, repeat: int, reason: str) -> None:
        failures[arm, repeat] = reason

    async def subject(path: Path, request: dict, output: Path, auth: bytes) -> int:
        assert auth == snapshot.encode()
        assert json.loads(path.read_bytes()) == request
        calls.append(request)
        failure = failures.pop((request["arm"], request["repeat"]), "")
        if failure == "container-exit":
            raise SystemExit(40)
        if failure == "provider":
            (output / "throttle.json").write_text('{"kind":"throttled","retry_after_s":0}')
            return 75
        _record_subject(request, output, status="timeout" if failure.startswith("timeout") else "completed")
        if "prompt" in request:
            proof = output / "prompt-evidence.json"
            proof.write_text(
                json.dumps(
                    {
                        "version": 2,
                        "arm": request["arm"],
                        "prompt": request["prompt"],
                        "verified": failure != "timeout-bad-prompt",
                        "gaps": [],
                        "requests": [
                            {
                                "root": True,
                                "toolSurfaceSha256": "a" * 64,
                                "requestId": f"{request['arm']}:{request['repeat']}",
                                **{key: request[key] for key in ("model", "effort", "provider")},
                            }
                        ],
                    }
                )
            )
            trial_path = output / "trial.json"
            trial = json.loads(trial_path.read_bytes())
            trial["promptEvidence"] = {"path": proof.name, "sha256": hashlib.sha256(proof.read_bytes()).hexdigest()}
            trial_path.write_text(json.dumps(trial))
        if failure == "timeout-no-verifier":
            failures[request["arm"], request["repeat"]] = "verifier-setup"
        return 68 if failure == "runner" else 0

    async def verify(request: dict, output: Path, *, network_filter: bool) -> None:
        assert network_filter
        assert (output / "model.patch").is_file()
        if failures.pop((request["arm"], request["repeat"]), "") == "verifier-setup":
            raise OSError("offline verifier staging refusal")
        verifier = output / "verifier"
        verifier.mkdir()
        (verifier / "process.json").write_text('{"exit":0}')
        (verifier / "reward.json").write_text('{"reward":1,"f2p_passed":2,"f2p_total":2,"p2p_passed":5,"p2p_total":5}')

    monkeypatch.setitem(scope, "_subject", subject)
    monkeypatch.setitem(scope, "_verify", verify)

    def container(command: list[str]) -> int:
        try:
            return main(command)
        except SystemExit as error:
            assert type(error.code) is int
            return error.code
        except OSError:
            # The fake uses a thread, while an unhandled staging error ends a real worker process.
            return 1

    aws.container = container
    cloud = tmp_path / "cloud.json"
    cloud.write_text(CONFIG.to_json())
    args = [
        "run", str(SUITE), "--baseline", source, "--candidate", source, "--set", "model=gpt-6-luna", "--set",
        "effort=medium", "--set", "auth_profile=test", "--cloud", str(cloud), "--concurrency", "1", *options,
    ]  # fmt: skip
    return args, calls, fail


def test_coding_worker_refuses_stale_controller_before_subject(
    coding_cloud: tuple[list[str], list[dict], Callable[..., None]],
    tmp_path: Path,
    aws: FakeAws,
) -> None:
    """The actual worker compares the staged controller digest before starting a subject."""
    args, calls, _ = coding_cloud
    stamp = tmp_path / "image/controller/controller.sha256"
    stamp.write_text("a" * 64 + "\n")

    assert (
        main([*args, "--run-dir", str(tmp_path / "stale"), "--cases", "dasel-html-document-format", "--execute"]) == 2
    )
    assert len(aws.operations("RunTask")) == 2
    assert not calls


def test_coding_panel_balances_pairs_and_regrades_review(
    coding_cloud: tuple[list[str], list[dict], Callable[..., None]],
    tmp_path: Path,
    aws: FakeAws,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """The normal CLI launches balanced pairs, refuses duplicate or drifted rows, and regrades offline."""
    args, calls, _ = coding_cloud
    run = tmp_path / "panel"
    args = [*args, "--run-dir", str(run), "--repeats", "3"]
    assert main(args) == 0
    assert "18 trials" in capsys.readouterr().out
    assert not run.exists() and not aws.calls
    assert main([*args, "--execute"]) == 0
    report_path = Path(
        next(
            line.removeprefix("Agent report: ")
            for line in capsys.readouterr().out.splitlines()
            if line.startswith("Agent report: ")
        )
    )
    agent_index = json.loads(report_path.read_bytes())
    assert {case["case"] for case in agent_index["cases"]} == CASES
    detail = json.loads((report_path.parent / agent_index["cases"][0]["detail"]).read_bytes())
    assert len(detail["trials"]) == 6 and detail["trials"][0]["metrics"]["patch"]["original_reward"] == 1
    assert len(aws.operations("RunTask")) == 18
    pairs = list(zip(calls[::2], calls[1::2], strict=True))
    assert all((first["case"], first["repeat"]) == (second["case"], second["repeat"]) for first, second in pairs)
    assert all(first["arm"] != second["arm"] for first, second in pairs)
    assert sum(first["arm"] == "baseline" for first, _ in pairs) in (4, 5)
    for case in CASES:
        arms = [first["arm"] for first, _ in pairs if first["case"] == case]
        assert len(arms) == 3 and arms[0] == arms[2] != arms[1]

    def report(expected: int = 0) -> dict:
        capsys.readouterr()
        assert main(["compare", str(run), "--json"]) == expected
        return json.loads(capsys.readouterr().out)

    tied = report()
    assert "root Chat only" in tied["suite"]["interpretation"]
    assert "Child routing" in tied["suite"]["interpretation"]
    assert tied["verdict"] == "unchanged" and set(tied["primary"]["ties"]) == CASES
    assert tied["cost"]["equivalent_usd"]["baseline"]["total"] == 4.5
    assert tied["cost"]["billed_usd"]["baseline"]["total"] is None
    assert next(m for m in tied["metrics"] if m["name"] == "child_sessions")["baseline"] == 1
    review = run / "coding-reviews.json"
    dasel, scc = "dasel-html-document-format", "scc-bounded-memory-spilling"
    slots = [(dasel, "baseline", 1), (dasel, "baseline", 2), (dasel, "candidate", 1), (scc, "candidate", 1)]
    review.write_text(
        json.dumps(
            {
                hashlib.sha256(
                    (run / "trials" / case / arm / str(repeat) / "attempt-1/trial.json").read_bytes()
                ).hexdigest(): {"confirmedSolutionLookup": True, "evidence": "lookup-events.jsonl row 1"}
                for case, arm, repeat in slots
            }
        )
    )
    assert main(["grade", str(run)]) == 0
    assert capsys.readouterr().out.split("Agent report: ")[1].splitlines()[0] != str(report_path)
    exact_tie = report()
    assert exact_tie["verdict"] == "unchanged" and exact_tie["primary"]["gain"] == 0
    assert exact_tie["primary"]["wins"] == [dasel] and exact_tie["primary"]["losses"] == [scc]
    assert exact_tie["primary"]["ties"] == ["textual-kitty-key-phases"]

    trial = next(run.glob("trials/*/candidate/1/attempt-1/trial.json"))
    original = trial.read_bytes()
    trial_hash = hashlib.sha256(original).hexdigest()
    case = json.loads(original)["case"]
    review.write_text(
        json.dumps({trial_hash: {"confirmedSolutionLookup": True, "evidence": "lookup-events.jsonl row 1"}})
    )
    assert main(["grade", str(run)]) == 0
    regressed = report()
    assert regressed["verdict"] == "regressed" and regressed["primary"]["losses"] == [case]
    assert next(m for m in regressed["metrics"] if m["name"] == "original_reward")["candidate"] == 1
    assert trial.read_bytes() == original and len(aws.operations("RunTask")) == 18

    log_file = run / "logs" / regressed["log"]
    log = read_eval_log(str(log_file))
    assert log.samples
    original_sample = log.samples[0]
    duplicate = original_sample.model_copy(deep=True, update={"id": "duplicate"})
    duplicate.store[RECORD]["billed_usd"] = 1.0
    log.samples.append(duplicate)
    write_eval_log(log, str(log_file))
    assert main(["grade", str(run)]) == 0
    refused = report(2)
    assert refused["coverage"]["duplicated"] == [original_sample.id]
    assert main(["resume", str(run), "--execute"]) == 1
    assert len(aws.operations("RunTask")) == 18

    duplicate.metadata["identity"] = "different-treatment"
    log.samples[0] = duplicate
    log.samples.pop()
    write_eval_log(log, str(log_file))
    refused = report(2)
    assert refused["verdict"] == "no verdict"
    assert not refused["coverage"]["duplicated"]
    assert refused["coverage"]["drifted"] == [original_sample.id]
    assert main(["resume", str(run)]) == 1

    log.samples = log.samples[1:]
    write_eval_log(log, str(log_file))
    missing = report(2)
    assert missing["coverage"]["missing"] == [original_sample.id]
    assert main(["resume", str(run)]) == 0
    assert f"1 of 18 trials would run: {original_sample.id}" in capsys.readouterr().out
    assert main(["resume", str(run), "--execute"]) == 0
    assert report()["coverage"]["measured"] == 18
    assert len(aws.operations("RunTask")) == 18


def test_coding_resume_retries_only_measurement_gaps(
    coding_cloud: tuple[list[str], list[dict], Callable[..., None]],
    tmp_path: Path,
    aws: FakeAws,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Measure a timeout once, retry provider capacity, and resume an unmeasured cell without erasing history."""
    args, calls, fail = coding_cloud
    run = tmp_path / "recovery"
    directory = str(run)
    case = "dasel-html-document-format"
    fail("baseline", 1, "provider")
    fail("candidate", 1, "runner")
    fail("candidate", 2, "timeout-no-verifier")
    assert main([*args, "--run-dir", directory, "--cases", case, "--repeats", "2", "--execute"]) == 2
    assert {key.rsplit("/", 1)[1] for key in aws.objects} >= {"refusal.json", "result.json"}
    assert len(aws.operations("RunTask")) == 5
    output = capsys.readouterr().out
    index_path = Path(
        next(line.removeprefix("Agent report: ") for line in output.splitlines() if line.startswith("Agent report: "))
    )
    detail = json.loads((index_path.parent / "cases" / f"{case}.json").read_text())
    relevant = next(slot for slot in detail["trials"] if slot["key"] == f"{case}:candidate:1")
    assert relevant["causes"] == ["subject"]
    assert [item["cause"] for item in relevant["log_failures"]] == ["subject"]
    assert main(["resume", directory]) == 0
    assert f"1 of 4 trials would run: {case}:candidate:1" in capsys.readouterr().out
    assert main(["resume", directory, "--execute"]) == 0
    assert len(aws.operations("RunTask")) == 6
    assert (calls[-1]["arm"], calls[-1]["repeat"]) == ("candidate", 1)
    capsys.readouterr()
    assert main(["compare", directory, "--json"]) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["verdict"] == "regressed" and result["primary"]["losses"] == [case]
    assert result["attempts"][0]["failed"] == [f"{case}:candidate:1"]
    assert result["cost"]["equivalent_usd"]["candidate"] == {"total": None, "known": 1, "of": 2, "subtotal": 0.5}
    assert result["measured_cost"]["equivalent_usd"]["candidate"] == {"total": 1.0, "known": 2, "of": 2}
    assert result["measured_cost"]["wall_s"]["candidate"]["total"] == 20.0


def test_cloud_exit_keeps_only_kind_and_code_in_history(
    coding_cloud: tuple[list[str], list[dict], Callable[..., None]],
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Use the real Fargate adapter and Inspect log to retain the worker's numeric exit in the agent report."""
    args, _, fail = coding_cloud
    case = "dasel-html-document-format"
    fail("candidate", 1, "container-exit")
    run = tmp_path / "failed-worker"
    assert main([*args, "--run-dir", str(run), "--cases", case, "--execute"]) == 2
    log, rows = read_trials(run)
    row = next(row for row in rows if row.key == f"{case}:candidate:1")
    assert row.error == "CloudTrialError('task: the task stopped with exit code 40')"
    output = capsys.readouterr().out
    path = Path(
        next(line.removeprefix("Agent report: ") for line in output.splitlines() if line.startswith("Agent report: "))
    )
    detail = json.loads((path.parent / "cases" / f"{case}.json").read_text())
    trial = next(trial for trial in detail["trials"] if trial["key"] == row.key)
    assert trial["log_failures"] == [{"log": f"logs/{log}", "cause": "cloud_task", "exit_code": 40}]


@pytest.mark.parametrize("coding_cloud", [True], indirect=True)
@pytest.mark.parametrize("resume_cap", ["1", "2"])
def test_prompt_resume_retries_invalid_receipt_not_verified_timeout(
    coding_cloud: tuple[list[str], list[dict], Callable[..., None]],
    tmp_path: Path,
    aws: FakeAws,
    capsys: pytest.CaptureFixture[str],
    resume_cap: str,
) -> None:
    """A rejected remote result stays private; resume launches only its slot under the recorded policy."""
    args, calls, fail = coding_cloud
    run = tmp_path / "prompt-recovery"
    case = "dasel-html-document-format"
    key = f"{case}:candidate:1"
    fail("candidate", 1, "timeout-bad-prompt")
    fail("baseline", 2, "timeout-no-verifier")
    assert main([*args, "--run-dir", str(run), "--cases", case, "--repeats", "2", "--execute"]) == 2
    before = len(aws.operations("RunTask"))
    capsys.readouterr()
    assert main(["compare", str(run), "--json"]) == 2
    report = json.loads(capsys.readouterr().out)
    assert report["coverage"]["unsettled"] == {key: "prompt_evidence_unverified"}
    assert next(metric for metric in report["metrics"] if metric["name"] == "timed_out")["per_case"][case] == {
        "baseline": [0.0, 1.0],
        "candidate": [1.0, 0.0],
    }
    assert main(["resume", str(run)]) == 0
    assert f"1 of 4 trials would run: {key}" in capsys.readouterr().out
    assert len(aws.operations("RunTask")) == before
    assert main(["resume", str(run), "--concurrency", resume_cap, "--execute"]) == (0 if resume_cap == "1" else 2)
    assert len(aws.operations("RunTask")) == before + 1
    assert (calls[-1]["arm"], calls[-1]["repeat"]) == ("candidate", 1)
    assert (run / "trials" / case / "candidate" / "1" / "attempt-1" / "prompt-evidence.json").is_file()
    capsys.readouterr()
    assert main(["compare", str(run), "--json"]) == (0 if resume_cap == "1" else 2)
    report = json.loads(capsys.readouterr().out)
    assert not report["coverage"].get("unsettled")
    assert report["primary"]["gain"] == 0.5
    assert (report["eligibility"].keys() == {"unmatched_admission"}) == (resume_cap == "2")
