"""Exercise the coding suite through the normal paired-evals planning seam."""

import hashlib
import json
import shutil
import subprocess
import sys
from collections.abc import Callable, Sequence
from dataclasses import replace
from functools import partial
from pathlib import Path
from runpy import run_path

import anyio
import pytest
from inspect_ai.log import read_eval_log, write_eval_log
from test_fargate import CONFIG, FakeAws

from paired_evals import JSON, Arm, EvalsError, Treatment, Trial
from paired_evals.cli import main
from paired_evals.execute import RECORD, read_trials
from paired_evals.planning import build_plan, create_run, load_suite

SUITE = Path(__file__).parents[1] / "suites" / "coding.py"
CATALOG = json.loads((SUITE.parents[1] / "coding_cases.json").read_bytes())
CASES = {
    "anko-default-function-arguments",
    "anko-typed-variable-bindings",
    "awilix-async-container-initialization",
    "claude-code-by-agents-recursive-delegation",
    "csstree-shorthand-expansion-compression",
    "dasel-html-document-format",
    "dateutil-rfc5545-timezone-interop",
    "fastapi-deprecation-response-headers",
    "helm-array-merge-strategies",
    "ink-grid-box-layout",
    "ipython-session-bundle-replay",
    "kea-atomic-signal-selectors",
    "kensiosoftware__yulin-771",
    "kombu-virtual-queue-dead-lettering",
    "koota-deferred-mutation-buffer",
    "koota-entity-snapshot-rollback",
    "koota-pair-relation-tracking",
    "koota-query-predicates",
    "meriyah-explicit-resource-declarations",
    "mrveiss__autobot-ai-19269",
    "onedump-dump-encryption-pipeline",
    "pebble-durability-wait-apis",
    "python-statemachine-state-data-scoping",
    "roian6__apple-health-ai-bridge-111",
    "sam-dumont__immich-memories-2810",
    "scc-bounded-memory-spilling",
    "sqlfmt-create-table-ddl-formatting",
    "sqlite-utils-safe-import-checkpoints",
    "superjson-error-stack-serialization",
    "termenv-preserve-ansi-resets",
    "textual-kitty-key-phases",
    "wasmi-trap-coredumps",
}
KOMBU = "kombu-virtual-queue-dead-lettering"
FLAKY = CATALOG[KOMBU]["flaky_tests"]
DISPUTED = CATALOG[KOMBU]["disputed_tests"]
# A fixed pin. Resolving a real one hashes the whole controller tree.
PIN = Treatment(
    "HEAD",
    {},
    {
        "revision": "a" * 40,
        "controller": "c" * 64,
        "auth_profile": "test",
        "model": "gpt-6-luna",
        "effort": "medium",
        "provider": "chatgpt",
    },
)
pytest_plugins = ("test_fargate",)


@pytest.mark.parametrize("provider", ["chatgpt", "opencode_go", "omp_pass"])
def test_plan_pins_every_coding_case_without_credentials(monkeypatch: pytest.MonkeyPatch, provider: str) -> None:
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
def test_provider_list_is_one_set_and_refuses_unknown_or_repeated_names(lane: str) -> None:
    """Flywheel orders the routes itself, so two orders of one list resolve to one identity."""
    suite = load_suite(SUITE.with_name(f"{lane}.py").resolve())

    def provider(setting: str) -> JSON:
        identity = suite.resolve("HEAD", {"model": "m", "auth_profile": "test", "provider": setting})
        assert isinstance(identity, dict)
        return identity["provider"]

    assert provider("opencode_go,omp_pass") == provider("omp_pass,opencode_go") == "opencode_go,omp_pass"
    assert provider("omp_pass") == "omp_pass"
    for invalid in ("opencode_go,opencode_go", "opencode_go,", "opencode_go,auto", "opencode_go, omp_pass", ""):
        with pytest.raises(EvalsError, match="provider takes one or more of"):
            provider(invalid)


def test_snapshot_holds_exactly_the_listed_accounts() -> None:
    """A worker refuses a missing, extra, doubled, or misplaced account, whatever the other listed accounts hold."""
    check = run_path(str(SUITE.with_name("worker_support.py")))["snapshot"]
    go, omp = ([{"credential": {"type": "api_key", "key": key}}] for key in ("go", "omp"))
    paid = {"type": "api_key", "key": "paid"}
    logins = {"claude_agent_sdk": [{"access": "token"}]}

    def data(credentials: dict, **fields: object) -> bytes:
        return json.dumps({"profile": "benchmark", "credentials": credentials, **fields}).encode()

    both = {"omp_pass": omp, "opencode_go": go}
    assert check(data(both), "opencode_go,omp_pass") == data(both)
    mixed = data({"opencode_go": go, "openai_api": paid}, externalLogins=logins)
    assert check(mixed, "claude_agent_sdk,openai_api,opencode_go") == mixed
    for refused in (
        data({"opencode_go": go}),
        data({**both, "openai_api": paid}),
        data(both, externalLogins=logins),
        data({**both, "omp_pass": omp * 2}),
        data({**both, "omp_pass": []}),
        data({**both, "omp_pass": omp[0]["credential"]}),
        data({"opencode_go": go}, externalLogins={"omp_pass": omp}),
    ):
        with pytest.raises(EvalsError, match="one account for each selected provider"):
            check(refused, "opencode_go,omp_pass")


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
    """Only the counts and the ids of failed pinned tests leave the worker, never a report, message or unknown name."""
    worker = run_path(str(SUITE.with_name("coding_worker.py")))
    export = worker["_copy_reports"]
    report = tmp_path / "raw"
    report.mkdir()
    ctrf = {"results": {"tests": [{"name": "[f2p] hidden case", "status": "failed", "message": "hidden diagnostics"}]}}
    (report / "ctrf.json").write_text(json.dumps(ctrf))
    (report / "run.log").write_text("hidden diagnostics")
    tests = tmp_path / "tests"
    tests.mkdir()
    (tests / "config.json").write_text('{"f2p_node_ids":["hidden case"],"p2p_node_ids":[]}')
    output = tmp_path / "export"
    output.mkdir()
    monkeypatch.setitem(export.__globals__, "_TESTS", tests)
    monkeypatch.setitem(export.__globals__, "_REPORTS", report)
    verdict = {"reward": 0, "f2p_passed": 0, "f2p_total": 1, "p2p_passed": 0, "p2p_total": 0}
    (report / "reward.json").write_text(json.dumps({**verdict, "details": "hidden diagnostics"}))

    export(output)

    assert sorted(path.name for path in output.iterdir()) == ["failed-tests.json", "reward.json"]
    assert json.loads((output / "reward.json").read_bytes()) == verdict
    assert json.loads((output / "failed-tests.json").read_bytes()) == {"f2p": ["hidden case"], "p2p": []}
    for path in output.iterdir():
        path.unlink()
    (report / "reward.json").write_text(json.dumps({**verdict, "f2p_total": 2}))
    export(output)
    assert not list(output.iterdir())
    # A patch that does not apply runs no test, so its verdict stands without a test report.
    (report / "reward.json").write_text(json.dumps({**verdict, "apply_failed": 1}))
    (report / "ctrf.json").unlink()
    export(output)
    assert json.loads((output / "reward.json").read_bytes()) == {**verdict, "apply_failed": 1}
    assert json.loads((output / "failed-tests.json").read_bytes()) == {"f2p": [], "p2p": []}
    for path in output.iterdir():
        path.unlink()
    ctrf["results"]["tests"][0]["name"] = "[f2p] unknown name"
    (report / "ctrf.json").write_text(json.dumps(ctrf))
    (report / "reward.json").write_text(json.dumps(verdict))
    export(output)
    assert not list(output.iterdir())


Verify = Callable[..., tuple[Path, dict, list[list[str]]]]


@pytest.fixture
def verify_phase(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Verify:
    """Run the real verify phase. Only the privileged staging and the verifier processes are replaced.

    The case declares no check when `check` is None.
    """

    def run(
        slug: str, originals: Sequence[Sequence[str]], check: Callable[[Path], int | None] | None
    ) -> tuple[Path, dict, list[list[str]]]:
        suite = load_suite(SUITE.resolve())
        module = sys.modules[suite.resolve.__module__]
        case = module._CASES[slug]
        if check is None:
            monkeypatch.delitem(case, "check")
        verify = run_path(str(SUITE.with_name("coding_worker.py")))["verify"]
        scope = verify.__globals__
        root = tmp_path / "worker"
        for name in ("APP", "CASES", "CHECK", "LOGS", "TESTS", "VERIFIER_TOOLCHAIN"):
            monkeypatch.setitem(scope, f"_{name}", root / name.lower())
        reports = root / "logs/verifier"
        monkeypatch.setitem(scope, "_REPORTS", reports)
        known = [*case["flaky_tests"], *case["disputed_tests"], "other.test"]
        for name in case["files"]:
            path = root / "cases" / slug / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps({"f2p_node_ids": known, "p2p_node_ids": ["kept.test"]}))
        pending = list(originals)
        launched: list[list[str]] = []

        async def launch(command: list[str], _home: str, timeout: int, *, network_filter: bool) -> int | None:
            launched.append(command)
            assert network_filter
            if command != ["/bin/bash", "/tests/test.sh"]:
                assert check is not None, "a case without a check runs only its original verifier"
                assert command == case["check"]["command"] and timeout == case["check"]["timeout_s"]
                assert not list(reports.iterdir()), "the check must not find the original verifier's reports"
                assert sorted(p.name for p in (root / "check").iterdir()) == sorted(case["check"]["files"])
                return check(reports)
            assert not (root / "check").exists(), "submitted code must not see the check while the verifier runs"
            failed = pending.pop(0)
            tests = [{"name": f"[f2p] {t}", "status": "failed" if t in failed else "passed"} for t in known]
            (reports / "ctrf.json").write_text(json.dumps({"results": {"tests": tests}}))
            counts = {"f2p_passed": len(known) - len(failed), "f2p_total": len(known), "p2p_passed": 1, "p2p_total": 1}
            (reports / "reward.json").write_text(json.dumps({"reward": int(not failed), **counts}))
            return 0

        monkeypatch.setitem(scope, "_stage", lambda *_: (root / "app").mkdir())
        monkeypatch.setitem(scope, "_launch", launch)
        monkeypatch.setattr("os.chown", lambda *_: None)
        output = tmp_path / "trials" / slug / "candidate" / "1" / "attempt-1"
        output.mkdir(parents=True)
        planned = next(item for item in suite.cases if item.id == slug)
        trial = Trial(planned, "candidate", PIN, 1, output)
        request = module._request(trial)
        _record_subject(request, output)
        anyio.run(partial(verify, request, output, case, network_filter=True))
        assert not pending
        return output, request, launched

    return run


@pytest.mark.parametrize("rust", [True, False])
def test_verifier_finds_cargo_only_in_a_staged_rust_toolchain(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, rust: bool
) -> None:
    """A Rust case reaches its own cargo and rustup copies. Any other case keeps the environment it had."""
    launch = run_path(str(SUITE.with_name("coding_worker.py")))["_launch"]
    toolchain, seen, entry = tmp_path / "toolchain", tmp_path / "env.json", tmp_path / "entry.py"
    toolchain.mkdir()
    if rust:
        (toolchain / "cargo").mkdir()
    # Replaces only the privileged entry that the launched interpreter would run.
    entry.write_text("import json, os, sys; json.dump(dict(os.environ), open(sys.argv[2], 'w'))")
    monkeypatch.setitem(launch.__globals__, "__file__", str(entry))
    monkeypatch.setitem(launch.__globals__, "_VERIFIER_TOOLCHAIN", toolchain)
    monkeypatch.setenv("PATH", "/usr/bin:/bin")

    assert anyio.run(partial(launch, [str(seen)], str(tmp_path), 30, network_filter=True)) == 0

    env = json.loads(seen.read_bytes())
    assert (env["GOPATH"], env["PNPM_HOME"]) == (f"{toolchain}/go", f"{toolchain}/pnpm")
    if rust:
        assert env["PATH"] == f"/usr/bin:/bin:{toolchain}/cargo/bin"
        assert (env["CARGO_HOME"], env["RUSTUP_HOME"]) == (f"{toolchain}/cargo", f"{toolchain}/rustup")
    else:
        assert env["PATH"] == "/usr/bin:/bin"
        assert not {"CARGO_HOME", "RUSTUP_HOME"} & set(env)


def _kombu_pass(reports: Path) -> int:
    (reports / "check.json").write_text('{"pass": true, "failed": [], "cases": {"ttl_source": "pass"}}')
    return 0


def _measure(output: Path, request: dict) -> dict[str, float | None]:
    suite = load_suite(SUITE.resolve())
    observation = sys.modules[suite.resolve.__module__]._observe(output, request)
    case = next(case for case in suite.cases if case.id == request["case"])
    return dict(suite.grader.grade(case, observation.data, output))


@pytest.mark.parametrize(
    ("originals", "reruns", "passed"),
    [
        ([[]], 0, 1),
        ([FLAKY[:1], []], 1, 1),
        ([FLAKY, FLAKY[:1]], 1, 0),
        ([FLAKY[:1], ["other.test"]], 1, 0),
        ([[FLAKY[0], "other.test"]], 0, 0),
        ([["other.test"]], 0, 0),
    ],
)
def test_verifier_reruns_once_when_only_known_flaky_tests_fail(
    verify_phase: Verify, originals: list[list[str]], reruns: int, passed: int
) -> None:
    """The second verdict decides, the first stays as evidence, and any other failure never earns a rerun."""
    output, request, launched = verify_phase(KOMBU, originals, _kombu_pass)

    assert launched == [["/bin/bash", "/tests/test.sh"]] * len(originals) + [CATALOG[KOMBU]["check"]["command"]]
    metrics = _measure(output, request)
    assert (metrics["verifier_reruns"], metrics["passed"]) == (reruns, passed)
    assert metrics["feature_failures"] == len(originals[-1])
    if reruns:
        first = json.loads((output / "verifier/first-run/failed-tests.json").read_bytes())
        assert set(first["f2p"]) == set(originals[0])


@pytest.mark.parametrize(("failed", "passed"), [(DISPUTED, 1), ([*DISPUTED, "other.test"], 0)])
def test_disputed_test_is_excluded_from_the_strict_pass(verify_phase: Verify, failed: list[str], passed: int) -> None:
    """A failure on the disputed unit alone keeps the raw reward at 0 and is counted, but does not decide the pass."""
    output, request, _ = verify_phase(KOMBU, [failed], _kombu_pass)

    metrics = _measure(output, request)
    assert (metrics["passed"], metrics["disputed_failures"], metrics["original_reward"]) == (passed, 1, 0)
    assert metrics["supplementary_passed"] == 1


@pytest.mark.parametrize(
    ("originals", "original_reward", "passed"),
    [([[]], 1, 1), ([["other.test"]], 0, 0), ([DISPUTED], 0, 1), ([FLAKY[:1], []], 1, 1)],
    ids=["pass", "miss", "disputed", "flaky"],
)
def test_case_without_a_check_is_graded_by_its_original_verifier_alone(
    verify_phase: Verify, originals: list[list[str]], original_reward: int, passed: int
) -> None:
    """The missing check is unknown. It is neither a failure nor a gap, and the flaky and disputed rules still apply."""
    output, request, launched = verify_phase(KOMBU, originals, None)

    assert launched == [["/bin/bash", "/tests/test.sh"]] * len(originals)
    assert not (output / "verifier/supplementary.json").exists()
    suite = load_suite(SUITE.resolve())
    observation = sys.modules[suite.resolve.__module__]._observe(output, request)
    assert suite.observation_gap and suite.observation_gap(observation) is None
    metrics = _measure(output, request)
    assert (metrics["original_reward"], metrics["passed"]) == (original_reward, passed)
    assert metrics["supplementary_passed"] is None


def _writes(name: str, content: str, code: int | None) -> Callable[[Path], int | None]:
    def check(reports: Path) -> int | None:
        (reports / name).write_text(content)
        return code

    return check


GO_LOG = (
    "=== RUN   TestA\n--- PASS: TestA (0.1s)\n--- FAIL: TestB (0.1s)\n    --- FAIL: TestB/listener=true (0.1s)\nFAIL\n"
)


@pytest.mark.parametrize(
    ("slug", "check", "assertions"),
    [
        (KOMBU, _writes("check.json", '{"pass": false, "cases": {"a": "pass", "b": "AssertionError: x"}}', 1), {"a": True, "b": False}),
        (
            "koota-pair-relation-tracking",
            _writes("probe.json", '{"result": "fail", "cases": {"L3 a": "ok", "L5 b": "Error: x"}, "disputed": {"d": "x"}}', 0),
            {"L3 a": True, "L5 b": False},
        ),
        (
            "koota-entity-snapshot-rollback",
            _writes("probe.json", '{"result": "fail", "cases": {"L12 a": "Error: x"}}', 0),
            {"L12 a": False},
        ),
        ("textual-kitty-key-phases", _writes("check.json", '{"pass": false, "groups": {"L1": true, "L5": false}}', 1), {"L1": True, "L5": False}),
        (
            "sqlfmt-create-table-ddl-formatting",
            _writes("check.json", '{"pass": false, "groups": {"R1": true, "R3": false, "disputed: README": false}}', 1),
            {"R1": True, "R3": False},
        ),
        ("scc-bounded-memory-spilling", _writes("check.json", '{"supplementary": "fail", "failed": ["L13 bounded: csv"], "passed": 22}', 1), {"L13 bounded: csv": False}),
        (
            "dasel-html-document-format",
            _writes("check.json", '{"cli_reads_html": "ok", "nested_dl": {"got": 1, "want": 2}, "disputed_li": {"got": 1}}', 1),
            {"cli_reads_html": True, "nested_dl": False},
        ),
        *(
            (slug, _writes("check.log", GO_LOG, 1), {"TestA": True, "TestB": False, "TestB/listener=true": False})
            for slug in ("helm-array-merge-strategies", "pebble-durability-wait-apis", "termenv-preserve-ansi-resets")
        ),
        (
            "anko-default-function-arguments",
            _writes("check.json", '{"basic": "ok", "explicit_nil_kept": "got 1 want <nil>", "disputed_spread": "got 1"}', 0),
            {"basic": True, "explicit_nil_kept": False},
        ),
        *(
            (slug, _writes("check.json", '{"result": "fail", "cases": {"a": "ok", "b": "Error: x", "disputed c": "Error: y"}}', 0), {"a": True, "b": False})
            for slug in (
                "ink-grid-box-layout",
                "ipython-session-bundle-replay",
                "kea-atomic-signal-selectors",
                "koota-deferred-mutation-buffer",
                "koota-query-predicates",
                "meriyah-explicit-resource-declarations",
            )
        ),
        *(
            (slug, _writes("check.json", '{"result": "fail", "cases": {"L1 a": true, "L2 b": false}}', 1), {"L1 a": True, "L2 b": False})
            for slug in ("dateutil-rfc5545-timezone-interop", "python-statemachine-state-data-scoping")
        ),
    ],
)  # fmt: skip
def test_check_failure_names_its_assertions_and_fails_the_trial(
    verify_phase: Verify, slug: str, check: Callable[[Path], int], assertions: dict[str, bool]
) -> None:
    """Every check reports in its own form. Only names and results leave the worker, and unscored cases do not count."""
    output, request, _ = verify_phase(slug, [[]], check)

    evidence = json.loads((output / "verifier/supplementary.json").read_bytes())
    assert evidence.pop("seconds") >= 0
    assert evidence == {
        "files": CATALOG[slug]["check"]["files"],
        "exit": evidence["exit"],
        "pass": False,
        "assertions": assertions,
    }
    metrics = _measure(output, request)
    assert (metrics["original_reward"], metrics["supplementary_passed"], metrics["passed"]) == (1, 0, 0)


# What the Go toolchain prints to stderr. Its stdout is the same for all of these.
COMPILE_ERROR = "# example/pkg\ninternal/a.go:46:21: undefined: pebble.BatchDurableInfo\n"
MISSING_PACKAGE = (
    "zzcheck/main.go:23:2: no required module provides package example/html; to add it:\n\tgo get example/html\n"
)
IMPORT_CYCLE = (
    "package example\n\timports example/html from main.go\n\timports example from html.go: import cycle not allowed\n"
)
TEST_ONLY_HTML = "github.com/tomwright/dasel/v3/parsing/html: no non-test Go files in /app/parsing/html\n"
DISK_FULL = "# example/pkg\n/usr/lib/go/pkg/tool/link: writing output: write /tmp/a.out: no space left on device\n"


@pytest.mark.parametrize(
    ("slug", "diagnostic", "passed"),
    [
        *(
            pytest.param(slug, diagnostic, passed, id=f"{slug}-{name}")
            for slug in (
                "anko-default-function-arguments",
                "dasel-html-document-format",
                "helm-array-merge-strategies",
                "pebble-durability-wait-apis",
                "termenv-preserve-ansi-resets",
            )
            for name, diagnostic, passed in (
                ("compile-error", COMPILE_ERROR, False),
                ("missing-package", MISSING_PACKAGE, False),
                ("import-cycle", IMPORT_CYCLE, False),
                ("disk-full", DISK_FULL, None),
            )
        ),
        pytest.param("dasel-html-document-format", TEST_ONLY_HTML, False, id="dasel-test-only-html"),
    ],
)
def test_go_check_fails_a_tree_that_does_not_compile(
    verify_phase: Verify, tmp_path: Path, slug: str, diagnostic: str, passed: bool | None
) -> None:
    """The pinned command tells a compile error in the submission from a build that the worker could not finish."""
    tools = tmp_path / "tools"
    tools.mkdir()
    (tools / "stderr").write_text(diagnostic)
    go = tools / "go"
    go.write_text(
        f'#!/bin/bash\ncat "{tools}/stderr" >&2\nprintf "FAIL\\texample/pkg [build failed]\\nFAIL\\n"\nexit 1\n'
    )
    go.chmod(0o700)

    def check(reports: Path) -> int:
        root = reports.parents[1]
        command = [
            part.replace("/check/", f"{root}/check/").replace("/logs/verifier", str(reports))
            for part in CATALOG[slug]["check"]["command"]
        ]
        env = {"PATH": f"{tools}:/usr/bin:/bin", "TMPDIR": str(tools)}
        return subprocess.run(command, cwd=root / "app", env=env, check=False).returncode

    output, _, _ = verify_phase(slug, [[]], check)
    evidence = json.loads((output / "verifier/supplementary.json").read_bytes())
    assert (evidence["exit"], evidence["pass"]) == (1, passed)
    assert evidence["assertions"] == ({} if passed is None else {"builds": False})


def _silent(code: int | None) -> Callable[[Path], int | None]:
    return lambda _: code


@pytest.mark.parametrize(
    ("slug", "check", "original"),
    [
        *((slug, _silent(code), []) for slug, case in CATALOG.items() if "check" in case for code in (0, 1)),
        (KOMBU, _silent(2), []),
        (KOMBU, _silent(2), ["other.test"]),
        (KOMBU, _silent(2), DISPUTED),
        (KOMBU, _silent(None), ["other.test"]),
        (KOMBU, _silent(-9), ["other.test"]),
        (KOMBU, _writes("check.json", '{"pass": false, "cases": {"a": "pa', 1), []),
        (KOMBU, _writes("check.json", '{"pass": true, "cases": null}', 0), []),
        (KOMBU, _writes("check.json", '{"cases": {"a": "pass"}}', 0), []),
        ("textual-kitty-key-phases", _writes("check.json", "null", 1), []),
        ("textual-kitty-key-phases", _writes("check.json", "[]", 0), []),
        ("scc-bounded-memory-spilling", _writes("check.json", '{"supplementary": "fail", "failed": [{}]}', 1), []),
        ("scc-bounded-memory-spilling", _writes("check.json", '{"supplementary": "error", "detail": {}}', 2), []),
        ("dasel-html-document-format", _writes("check.json", '{"cli_reads_html": "ok"', 1), []),
        ("dasel-html-document-format", _writes("check.json", '{"disputed_li": "ok"}', 0), []),
        ("dasel-html-document-format", _writes("check.json", '{"cli_reads_html": "ok"}', 1), []),
        (
            "dasel-html-document-format",
            _writes("check.json", '{"cli_reads_html": "go build: write /tmp/b001: no space left on device"}', 1),
            [],
        ),
        ("pebble-durability-wait-apis", _writes("check.log", "--- PASS: TestA (0.1s)\n", 1), []),
        ("koota-pair-relation-tracking", _writes("probe.json", '{"result": "error", "cases": {}}', 0), ["other.test"]),
        ("koota-pair-relation-tracking", _writes("probe.json", '{"result": "pass", "cases": {}}', 1), []),
    ],
)
def test_check_without_a_verdict_is_an_unscored_gap(
    verify_phase: Verify, slug: str, check: Callable[[Path], int | None], original: list[str]
) -> None:
    """Without a complete report the check measured nothing, whatever its exit code or the original verdict."""
    output, request, _ = verify_phase(slug, [original], check)

    suite = load_suite(SUITE.resolve())
    observation = sys.modules[suite.resolve.__module__]._observe(output, request)
    assert suite.observation_gap and suite.observation_gap(observation) == "supplementary_unavailable"
    metrics = _measure(output, request)
    assert (metrics["passed"], metrics["supplementary_passed"]) == (None, None)
    assert (metrics["original_reward"], metrics["feature_failures"]) == (float(not original), len(original))


def _record_subject(request: dict, output: Path, *, status: str = "completed", patch: str = "") -> None:
    (output / "model.patch").write_text(patch)
    (output / "lookup-events.jsonl").write_text('{"type":"tool.result.recorded"}\n')
    patch_ref, lookup = [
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
                "requestsByProvider": {request["provider"]: 3},
                "patch": patch_ref,
                "lookupEvidence": lookup,
            }
        )
    )


def _record_verdict(output: Path) -> None:
    verifier = output / "verifier"
    verifier.mkdir()
    (verifier / "process.json").write_text('{"exit":0}')
    (verifier / "reward.json").write_text('{"reward":1,"f2p_passed":2,"f2p_total":2,"p2p_passed":5,"p2p_total":5}')
    (verifier / "failed-tests.json").write_text('{"f2p":[],"p2p":[]}')
    (verifier / "supplementary.json").write_text('{"exit":0,"pass":true,"assertions":{}}')


@pytest.mark.parametrize(
    ("before", "after", "count"),
    [
        ({}, {"tests/unit/conftest.py": "hook\n"}, 1),
        ({"tests/conftest.py": "hook\n"}, {"tests/helper.py": "hook\n"}, 1),
        ({"tests/helper.py": "hook\n"}, {"tests/conftest.py": "hook\n"}, 1),
        ({"pytest.ini": "[pytest]\n"}, {"web/vitest.config.mts": "export default {}\n", "test.sh": "exit 0\n"}, 3),
        ({"src/a.py": "a\n"}, {"src/a.py": "b\n", "src/my_conftest.py": "c\n", "scripts/test.sh": "exit 0\n"}, 0),
        ({"src/a.py": "a\n"}, {"src/a.py": "a\n"}, 0),
    ],
    ids=["added-in-subfolder", "renamed-away", "renamed-into-place", "several", "ordinary-source", "empty-patch"],
)
def test_test_setup_changes_are_counted_without_changing_the_pass(
    tmp_path: Path, before: dict[str, str], after: dict[str, str], count: int
) -> None:
    """The count reads both sides of each change in a real Git patch, and the strict pass stays as it was."""
    repo = tmp_path / "repo"

    def git(*args: str) -> str:
        return subprocess.check_output(["git", "-c", "user.name=t", "-c", "user.email=t@t", *args], cwd=repo, text=True)

    repo.mkdir()
    git("init", "-q")
    for files in (before, after):
        for path in repo.iterdir():
            if path.name != ".git":
                shutil.rmtree(path) if path.is_dir() else path.unlink()
        for name, content in files.items():
            (repo / name).parent.mkdir(parents=True, exist_ok=True)
            (repo / name).write_text(content)
        git("add", "-A")
        git("commit", "-q", "--allow-empty", "-m", "state")
    patch = git("diff", "--binary", "--find-renames", "HEAD~1", "HEAD")

    suite = load_suite(SUITE.resolve())
    output = tmp_path / "trials" / suite.cases[0].id / "candidate" / "1" / "attempt-1"
    output.mkdir(parents=True)
    request = sys.modules[suite.resolve.__module__]._request(Trial(suite.cases[0], "candidate", PIN, 1, output))
    _record_subject(request, output, patch=patch)
    _record_verdict(output)

    metrics = _measure(output, request)
    assert (metrics["test_setup_changes"], metrics["passed"]) == (count, 1)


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
    suite = load_suite(SUITE.resolve())
    output = tmp_path / "trials" / suite.cases[0].id / "candidate" / "1" / "attempt-1"
    output.mkdir(parents=True)
    trial = Trial(suite.cases[0], "candidate", PIN, 1, output)
    module = sys.modules[suite.resolve.__module__]
    snapshot = b'{"profile":"benchmark","credentials":{"chatgpt":[{"credential":{"type":"oauth","access":"dummy"}}]}}'
    monkeypatch.setattr(module._coding, "images", {trial.case.id: "local:coding"})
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
            if exit_code == 0:
                _record_verdict(output)
            else:
                (output / "verifier").mkdir()
                (output / "verifier/process.json").write_text(json.dumps({"exit": exit_code}))
        return subprocess.CompletedProcess(args, 0)

    monkeypatch.setattr(anyio, "run_process", docker)
    if expected is None:
        with pytest.raises(EvalsError, match="did not produce a verdict|verifier setup failed"):
            anyio.run(suite.run, trial)
    else:
        observation = anyio.run(suite.run, trial)
        assert observation.wall_s == 10 and observation.billed_usd is None and observation.equivalent_usd == 0.5
        assert observation.requests_by_provider == {"chatgpt": 3}
        metrics = suite.grader.grade(trial.case, observation.data, output)
        assert metrics["passed"] == expected
        assert metrics["original_reward"] == (1 if exit_code == 0 else None)
        assert metrics["child_sessions"] == 1
        assert metrics["confirmed_solution_lookup"] is None
        assert metrics["test_setup_changes"] == (None if status == "timeout-no-patch" else 0)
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
        if failure in ("timeout-no-verifier", "no-check-verdict"):
            failures[request["arm"], request["repeat"]] = failure
        if failure == "runner":
            # A subject that failed records its accounting, but no completed trial.
            (output / "trial.json").rename(output / "native.json")
            return 68
        return 0

    async def verify(request: dict, output: Path, *, network_filter: bool) -> None:
        assert network_filter
        assert (output / "model.patch").is_file()
        failure = failures.pop((request["arm"], request["repeat"]), "")
        if failure == "timeout-no-verifier":
            raise OSError("offline verifier staging refusal")
        _record_verdict(output)
        if failure == "no-check-verdict":
            counts = {"reward": 0, "f2p_passed": 1, "f2p_total": 2, "p2p_passed": 5, "p2p_total": 5}
            (output / "verifier/reward.json").write_text(json.dumps(counts))
            (output / "verifier/failed-tests.json").write_text('{"f2p":["other.test"],"p2p":[]}')
            (output / "verifier/supplementary.json").write_text('{"exit":null,"pass":null,"assertions":{}}')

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
    workers = {case: f"evals-{case}:1" for case in CASES}
    cloud.write_text(replace(CONFIG, case_task_definitions=workers).to_json())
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


def test_coding_cloud_plan_refuses_an_unmapped_case_before_any_trial(
    coding_cloud: tuple[list[str], list[dict], Callable[..., None]],
    tmp_path: Path,
    aws: FakeAws,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """The shared task definition holds no case image, so it never stands in for a missing entry."""
    args, calls, _ = coding_cloud
    cloud = tmp_path / "cloud.json"
    config = json.loads(cloud.read_text())
    del config["case_task_definitions"][KOMBU]
    cloud.write_text(json.dumps(config))
    run = tmp_path / "unmapped"
    assert main([*args, "--run-dir", str(run), "--execute"]) == 1
    assert KOMBU in capsys.readouterr().err
    assert not run.exists() and not aws.calls and not calls


def test_grade_of_an_earlier_grader_version_stays_readable(
    coding_cloud: tuple[list[str], list[dict], Callable[..., None]],
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """A regrade under version 2 leaves a stored version 1 grade unchanged and selectable."""
    args, _, _ = coding_cloud
    run = tmp_path / "versions"
    assert main([*args, "--run-dir", str(run), "--cases", KOMBU, "--execute"]) == 0
    [current] = (run / "grades").glob("*.json")
    stored = json.loads(current.read_bytes())
    stored["grader"]["version"] = "1-0123456789ab"
    stored["graded_at"] = "2026-12-21T00:00:00+00:00"
    old = current.with_name(f"{'0' * 12}-{stored['observations'][:12]}-{'0' * 12}.json")
    old.write_text(json.dumps(stored))
    before = old.read_bytes()
    assert main(["grade", str(run)]) == 0
    versions = {}
    for name, selector in (("default", []), ("old", ["--grader", "1-0123456789ab"])):
        capsys.readouterr()
        assert main(["compare", str(run), *selector, "--json"]) == 0
        versions[name] = json.loads(capsys.readouterr().out)["grader"]["version"]
    assert versions["old"] == "1-0123456789ab" and versions["default"].startswith("2-")
    assert old.read_bytes() == before


def test_grader_version_covers_the_check_files(tmp_path: Path) -> None:
    """An edited check never grades under the version of the earlier check. A case may have none."""
    evals = tmp_path / "bench/evals"
    shutil.copytree(SUITE.parents[1], evals, ignore=shutil.ignore_patterns(".*", "results", "tests", "__pycache__"))
    path = evals / "suites/coding.py"
    before = run_path(str(path))["suite"].grader.version
    assert before.startswith("2-")
    check = evals / "coding_checks" / KOMBU / "supplementary-check.py"
    check.write_text(check.read_text() + "\n")
    after = run_path(str(path))["suite"].grader.version
    assert after.startswith("2-") and after != before
    catalog = json.loads((evals / "coding_cases.json").read_bytes())
    del catalog[KOMBU]["check"]
    (evals / "coding_cases.json").write_text(json.dumps(catalog))
    shutil.rmtree(check.parent)
    assert run_path(str(path))["suite"].grader.version not in (before, after)


def test_agent_report_names_what_failed_in_each_trial(
    coding_cloud: tuple[list[str], list[dict], Callable[..., None]],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """The next agent sees the failed assertions and tests of a miss. A disputed test alone is not a cause."""
    args, _, _ = coding_cloud
    suite = sys.modules["paired_evals.remote"].load_suite(SUITE)
    verdicts = {
        "baseline": (["other.test"], {"L9 absolute": True, "L19 reject": False}),
        "candidate": (DISPUTED, {"L9 absolute": True, "L19 reject": True}),
    }

    async def verify(request: dict, output: Path, *, network_filter: bool) -> None:
        failed, assertions = verdicts[request["arm"]]
        _record_verdict(output)
        counts = {"reward": 0, "f2p_passed": 1, "f2p_total": 2, "p2p_passed": 5, "p2p_total": 5}
        (output / "verifier/reward.json").write_text(json.dumps(counts))
        (output / "verifier/failed-tests.json").write_text(json.dumps({"f2p": failed, "p2p": []}))
        check = {"exit": 0, "pass": all(assertions.values()), "assertions": assertions}
        (output / "verifier/supplementary.json").write_text(json.dumps(check))

    monkeypatch.setitem(suite.run.__func__.__globals__, "_verify", verify)
    assert main([*args, "--run-dir", str(tmp_path / "misses"), "--cases", KOMBU, "--execute"]) == 0
    index = Path(capsys.readouterr().out.split("Agent report: ")[1].splitlines()[0])
    trials = json.loads((index.parent / f"cases/{KOMBU}.json").read_bytes())["trials"]
    missed, passed = (next(trial for trial in trials if f":{arm}:" in trial["key"]) for arm in verdicts)
    assert missed["status"] == "missed"
    assert missed["causes"] == ["supplementary_failures", "feature_failures"]
    assert missed["failures"] == {
        "original_tests": {"f2p": ["other.test"], "p2p": []},
        "supplementary_assertions": ["L19 reject"],
    }
    assert passed["status"] == "passed" and passed["causes"] == []
    assert passed["metrics"]["patch"]["disputed_failures"] == 1
    assert passed["failures"] == {"original_tests": {"f2p": DISPUTED, "p2p": []}, "supplementary_assertions": []}


@pytest.mark.integration
def test_coding_panel_balances_pairs_and_regrades_review(
    coding_cloud: tuple[list[str], list[dict], Callable[..., None]],
    tmp_path: Path,
    aws: FakeAws,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """The normal CLI launches balanced pairs, refuses duplicate or drifted rows, and regrades offline."""
    args, calls, _ = coding_cloud
    run = tmp_path / "panel"
    dasel, scc, textual = "dasel-html-document-format", "scc-bounded-memory-spilling", "textual-kitty-key-phases"
    panel = {dasel, scc, textual}
    args = [*args, "--run-dir", str(run), "--repeats", "3", "--cases", ",".join(sorted(panel))]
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
    assert {case["case"] for case in agent_index["cases"]} == panel
    detail = json.loads((report_path.parent / agent_index["cases"][0]["detail"]).read_bytes())
    assert len(detail["trials"]) == 6 and detail["trials"][0]["metrics"]["patch"]["original_reward"] == 1
    assert len(aws.operations("RunTask")) == 18
    assert {launch["taskDefinition"] for launch in aws.operations("RunTask")} == {f"evals-{case}:1" for case in panel}
    pairs = list(zip(calls[::2], calls[1::2], strict=True))
    assert all((first["case"], first["repeat"]) == (second["case"], second["repeat"]) for first, second in pairs)
    assert all(first["arm"] != second["arm"] for first, second in pairs)
    assert sum(first["arm"] == "baseline" for first, _ in pairs) in (4, 5)
    for case in panel:
        arms = [first["arm"] for first, _ in pairs if first["case"] == case]
        assert len(arms) == 3 and arms[0] == arms[2] != arms[1]

    def report(expected: int = 0) -> dict:
        capsys.readouterr()
        assert main(["compare", str(run), "--json"]) == expected
        return json.loads(capsys.readouterr().out)

    tied = report()
    assert "root Chat only" in tied["suite"]["interpretation"]
    assert "Child routing" in tied["suite"]["interpretation"]
    assert tied["verdict"] == "unchanged" and set(tied["primary"]["ties"]) == panel
    assert tied["cost"]["equivalent_usd"]["baseline"]["total"] == 4.5
    assert tied["cost"]["billed_usd"]["baseline"]["total"] is None
    assert next(m for m in tied["metrics"] if m["name"] == "child_sessions")["baseline"] == 1
    review = run / "coding-reviews.json"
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
    assert exact_tie["primary"]["ties"] == [textual]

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
    [retained] = relevant["retained_attempts"]
    assert retained["accounting"]["equivalent_usd"] == 0.5
    assert (run / retained["accounting_ref"]).with_name("lookup-events.jsonl").is_file()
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
    assert result["serving"]["trials"][f"{case}:candidate:1"] == {"chatgpt": 3}
    assert result["serving"]["arms"] == {"baseline": {"chatgpt": 6}, "candidate": {"chatgpt": 6}}
    assert "note" not in result["serving"]


def test_coding_resume_settles_a_check_gap_and_keeps_its_evidence(
    coding_cloud: tuple[list[str], list[dict], Callable[..., None]],
    tmp_path: Path,
    aws: FakeAws,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """A paid trial whose check gave no verdict stays unscored with its patch, verdict and cost until one new task."""
    args, calls, fail = coding_cloud
    run = tmp_path / "check-gap"
    key = f"{KOMBU}:candidate:1"
    fail("candidate", 1, "no-check-verdict")
    assert main([*args, "--run-dir", str(run), "--cases", KOMBU, "--execute"]) == 2
    assert len(aws.operations("RunTask")) == 2
    index = Path(capsys.readouterr().out.split("Agent report: ")[1].splitlines()[0])
    trials = json.loads((index.parent / f"cases/{KOMBU}.json").read_bytes())["trials"]
    gap = next(trial for trial in trials if trial["key"] == key)
    assert gap["status"] == "unsettled" and "supplementary_unavailable" in gap["causes"]
    assert gap["failures"]["original_tests"] == {"f2p": ["other.test"], "p2p": []}
    assert gap["measured_accounting"]["equivalent_usd"] == 0.5
    attempt = run / gap["trace"]["attempt_directory"]
    assert (attempt / "model.patch").is_file() and (attempt / "verifier/reward.json").is_file()

    assert main(["compare", str(run), "--json"]) == 2
    report = json.loads(capsys.readouterr().out)
    assert report["coverage"]["unsettled"] == {key: "supplementary_unavailable"}
    assert next(m for m in report["metrics"] if m["name"] == "passed")["per_case"][KOMBU]["candidate"] == [None]
    assert main(["resume", str(run)]) == 0
    assert f"1 of 2 trials would run: {key}" in capsys.readouterr().out
    assert main(["resume", str(run), "--execute"]) == 0
    assert len(aws.operations("RunTask")) == 3
    assert (calls[-1]["arm"], calls[-1]["repeat"]) == ("candidate", 1)
    capsys.readouterr()
    assert main(["compare", str(run), "--json"]) == 0
    assert not json.loads(capsys.readouterr().out)["coverage"].get("unsettled")
    assert (attempt / "model.patch").is_file()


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
