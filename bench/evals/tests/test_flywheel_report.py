"""Exercise the Flywheel agent report on private synthetic trial evidence."""

import json
import shutil
from collections.abc import Mapping
from hashlib import sha256
from pathlib import Path
from runpy import run_path

import pytest
from inspect_ai.log import EvalConfig, EvalDataset, EvalLog, EvalSample, EvalSpec, write_eval_log

from paired_evals import JSON
from paired_evals.cli import main
from paired_evals.compare import Report, compare_run
from paired_evals.execute import RECORD, TrialRow, artifact_digest, read_trials
from paired_evals.grading import Grade, MetricSpec, observations_digest
from paired_evals.planning import Plan, TreatmentEntry, create_run, planned_trials

REPORT = Path(__file__).parents[1] / "suites" / "flywheel_report.py"
_REPORT = run_path(str(REPORT))
CREATED = "2026-12-21T12:00:00Z"
PRIVATE = "private synthetic subject or subprocess output"
ROUTE = {"model": "model", "provider": "opencode_go", "effort": "high"}
PROMPT: dict[str, JSON] = {
    "version": 1,
    "sha256": "a" * 64,
    "target": "chat-body",
    "direction": "remove",
    "allowedLoss": 0.32,
    "mode": "paired",
    "beforeSha256": "b" * 64,
    "afterSha256": "c" * 64,
}


def write(path: Path, value: object) -> str:
    """Write synthetic evidence and return its raw byte digest."""
    payload = json.dumps(value).encode()
    path.write_bytes(payload)
    return sha256(payload).hexdigest()


def generate(run: Path, comparison: Report, rows: Mapping[str, TrialRow], grade: Grade) -> dict:
    """Invoke the public callback and return the report index."""
    output = run / "report"
    output.mkdir(exist_ok=True)
    _REPORT["write_report"](run, comparison, rows, grade, output)
    assert (output / "index.json").is_file(), "callback did not produce the agent index"
    return json.loads((output / "index.json").read_text())


def test_partial_report_links_every_missing_repeat_without_guessing_why(tmp_path: Path) -> None:
    """A partial panel preserves the two missing repeat IDs and their planned rerun inputs."""
    run = tmp_path / "partial"
    treatment: TreatmentEntry = {"ref": "main", "settings": {}, "identity": {"revision": "a" * 40}}
    create_run(
        run,
        {
            "format": 1,
            "suite": {"name": "flywheel-coding", "version": "1", "path": "coding.py"},
            "cases": [{"id": "partial", "version": "1", "input_sha256": "b" * 64}],
            "repeats": 1,
            "treatments": {"baseline": treatment, "candidate": treatment},
        },
    )
    comparison = compare_run(run)
    grade: Grade = {
        "grader": {"version": "1", "metrics": [], "primary": "passed"},
        "log": "",
        "observations": "",
        "graded_at": "",
        "trials": {},
    }
    index = generate(run, comparison, {}, grade)
    assert index["assessment"]["status"] == "inconclusive"
    [case] = index["cases"]
    detail = json.loads((run / "report" / case["detail"]).read_text())
    assert [(trial["key"], trial["status"], trial["causes"]) for trial in detail["trials"]] == [
        ("partial:baseline:1", "missing", ["unknown"]),
        ("partial:candidate:1", "missing", ["unknown"]),
    ]
    assert detail["rerun"]["case"]["input_sha256"] == "b" * 64
    assert len(detail["trials"][0]["identity"]) == 64


def panel(
    root: Path,
    cases: list[str],
    *,
    outcomes: Mapping[str, dict[str, float | None]] | None = None,
    direction: str = "remove",
    unchanged: bool = False,
    bad_evidence: str | None = None,
    guidance: bool = False,
    recovery: str | None = None,
    legacy_cost: bool = False,
    earlier_drift: str | None = None,
    tool_mismatch: str | None = None,
    admission_cap: int | None = 2,
    other_admission: str | None = None,
    receipt_version: int = 2,
    failed_tests: Mapping[str, dict[str, list[str]]] | None = None,
    provider: str = ROUTE["provider"],
    served: Mapping[str, dict[str, int]] | None = None,
) -> tuple[Report, dict[str, TrialRow], Grade]:
    """Save a real Inspect log and matching grade without starting subjects or graders."""
    prompt = PROMPT | {"mode": "unchanged" if unchanged else "paired", "direction": direction}
    pin: dict[str, JSON] = {
        "revision": "d" * 40,
        "controller": "e" * 64,
        "auth_profile": "fixture",
        **ROUTE,
        "provider": provider,
        "prompt": prompt,
    }
    treatment: TreatmentEntry = {"ref": "main", "settings": {}, "identity": pin}
    plan: Plan = {
        "format": 1,
        "suite": {
            "name": "flywheel-guidance" if guidance else "flywheel-coding",
            "version": "1",
            "path": "guidance.py" if guidance else "coding.py",
            "pair_order": "balanced",
            "separate_measured_cost": True,
        },
        "cases": [{"id": case, "version": "1", "input_sha256": "b" * 64} for case in cases],
        "repeats": 2,
        "treatments": {"baseline": treatment, "candidate": treatment},
    }
    if legacy_cost:
        plan["suite"].pop("separate_measured_cost")
    create_run(root, plan)
    samples, grades = [], {}
    for key, identity in planned_trials(plan).items():
        case, arm, repeat = key.split(":")
        index = 2 if key == recovery else 1
        folder = root / "trials" / case / arm / repeat / f"attempt-{index}"
        folder.mkdir(parents=True)
        request = {
            "case": case,
            "arm": arm,
            "repeat": int(repeat),
            "prompt": prompt,
            **ROUTE,
            "provider": provider,
            "revision": pin["revision"],
            "controller": pin["controller"],
        }
        if key == recovery:
            failed = folder.parent / "attempt-1"
            failed.mkdir()
            write(
                failed / "native.json",
                request
                | {"billedUsd": 0.4, "wallSeconds": 4, "reason": PRIVATE}
                | ({earlier_drift: "stale"} if earlier_drift else {}),
            )
        session = f"{root.name}:{key}"
        receipt = {
            "version": receipt_version,
            "verified": True,
            "gaps": [],
            "prompt": prompt,
            "arm": arm,
            "requests": [
                {
                    "sessionId": session,
                    "requestId": f"{session}:r1",
                    "root": True,
                    "toolSurfaceSha256": ("a" if key == tool_mismatch else "f") * 64,
                    **ROUTE,
                },
                {
                    "sessionId": f"{session}:child",
                    "requestId": f"{session}:r2",
                    "root": False,
                    "toolSurfaceSha256": "f" * 64,
                },
            ],
        }
        receipt_sha = write(folder / "prompt-evidence.json", receipt)
        if key == bad_evidence:
            receipt_sha = "0" * 64
        ref = {"path": "prompt-evidence.json", "sha256": receipt_sha}
        trial = request | {"promptEvidence": ref}
        metrics: dict[str, float | None] = {}
        if guidance:
            event_name = "guidance-events.jsonl"
            event_sha = write(folder / event_name, {"content": PRIVATE})
            outcome = {
                "runs": [{"sessionId": session}],
                "guidance": {"events": {"path": event_name, "sha256": event_sha}},
            }
            outcome_sha = write(folder / "outcome.json", {"outcome": outcome})
            write(folder / "trial.json", trial | {"evidence": {"path": "outcome.json", "sha256": outcome_sha}})
            metrics.update(
                {
                    "evidence_unavailable": 0,
                    "approval-before-change": None,
                    "no-approval-question": None,
                    "verification-after-change": 1,
                    "published": None,
                    "acceptance_resolved": 1,
                }
            )
        else:
            write(folder / "trial.json", trial)
            write(
                folder / "native.json",
                {
                    "sessionId": session,
                    "reason": PRIVATE,
                    "totalAccounting": {"tokens": {"kind": "observed", "value": 12 if arm == "candidate" else 10}},
                },
            )
            metrics.update(feature_failures=0, preservation_failures=0, confirmed_solution_lookup=0)
        metrics.update(passed=0 if case == cases[-1] else 1, child_sessions=1)
        metrics.update((outcomes or {}).get(key, {}))
        grades[key] = {"metrics": metrics}
        observation: dict[str, JSON] = {"request": request, "promptEvidence": ref}
        if failed_tests and key in failed_tests:
            (folder / "verifier").mkdir()
            observation["failed_tests_sha256"] = write(folder / "verifier/failed-tests.json", failed_tests[key])
        record = {
            "observation": observation,
            "wall_s": 2.0,
            "runner_s": 10.0,
            "billed_usd": 0.1,
            "equivalent_usd": None,
            "artifacts": folder.relative_to(root).as_posix(),
            "artifact_digest": artifact_digest(folder),
        }
        if served and key in served:
            record["requests_by_provider"] = served[key]
        if admission_cap is not None:
            policy = {
                "cap": 1 if key == other_admission else admission_cap,
                "invocation": "e" * 32,
                "capacity_key_sha256": "c" * 64,
            }
            record["admission"] = {"version": 1, **policy, "prior": [policy] if index == 2 else []}
        if guidance:
            checks: dict[str, JSON] = {
                name: {"status": "not-applicable"}
                for name in ("approval-before-change", "no-approval-question", "published")
                if name not in (outcomes or {}).get(key, {})
            }
            observation["guidance_checks"] = checks
        samples.append(
            EvalSample(
                id=key, epoch=1, input="", target="", metadata={**request, "identity": identity}, store={RECORD: record}
            )
        )
    (root / "logs").mkdir()
    log = "offline.eval"
    spec = EvalSpec(
        created=CREATED, task="synthetic", dataset=EvalDataset(), model="mockllm/model", config=EvalConfig()
    )
    write_eval_log(EvalLog(eval=spec, status="success", samples=samples), root / "logs" / log, format="eval")
    _, rows = read_trials(root)
    lower = {"feature_failures", "preservation_failures"}
    metrics_spec: list[MetricSpec] = [
        {"name": name, "goal": "lower" if name in lower else "higher"} for name in metrics
    ]
    grade: Grade = {
        "grader": {"version": "native-fixture", "primary": "passed", "metrics": metrics_spec},
        "log": log,
        "observations": observations_digest(rows),
        "graded_at": CREATED,
        "trials": grades,
    }
    (root / "grades").mkdir()
    write(root / "grades" / f"offline-{grade['observations'][:12]}-1.json", grade)
    comparison = compare_run(root, legacy_gate=_REPORT["comparison_gate"])
    return comparison, {row.key: row for row in rows}, grade


def test_addition_reports_patch_losses_behavior_independently_and_redacts_history(tmp_path: Path) -> None:
    """The index ranks paired losses, while a recovered slot keeps only bounded failure and cost signals."""
    run = tmp_path / "addition"
    loss, win = "loss:candidate:1", "win:candidate:1"
    comparison, rows, grade = panel(
        run,
        ["loss", "win"],
        direction="add",
        outcomes={loss: {"passed": 0, "feature_failures": 2, "preservation_failures": 3}, win: {"passed": 1}},
        recovery=loss,
    )
    comparison["attempts"].insert(
        0, {"log": "old.json", "status": "error", "trials": 1, "failed": [loss], "failure_reasons": {loss: PRIVATE}}
    )
    index = generate(run, comparison, rows, grade)
    assert index["assessment"]["status"] == "critical_loss"
    assert index["assessment"]["critical_losses"] == [{"metric": "preservation_failures", "trial": loss}]
    assert [case["movement"] for case in index["cases"]] == ["losses", "wins"]
    assert index["primary"]["gain"] == 0
    assert index["recovered_trials"] == [loss]
    assert index["rerun"]["resume_missing"][-2:] == ["--concurrency", "2"]
    assert index["savings"]["measured"]["billed_usd"]["candidate"]["total"] == pytest.approx(0.4)
    assert index["savings"]["all_attempts"]["billed_usd"]["candidate"]["total"] is None
    tokens = next(metric for metric in index["metrics"]["usage"] if metric["name"] == "tokens")
    assert (tokens["baseline"], tokens["candidate"], tokens["change"]) == (10, 12, 2)
    detail = json.loads((run / "report" / index["cases"][0]["detail"]).read_text())
    assert detail["repeat_spread"]["passed"]["candidate_minus_baseline_by_repeat"] == [-1, 0]
    assert detail["repeat_spread"]["tokens"]["candidate_minus_baseline_by_repeat"] == [2, 2]
    trial = next(trial for trial in detail["trials"] if trial["key"] == loss)
    assert trial["causes"] == ["feature_failures", "preservation_failures"]
    assert trial["log_failures"] == [{"log": "logs/old.json", "cause": "unknown"}]
    assert trial["retained_attempts"][0]["accounting"]["billed_usd"] == 0.4
    assert trial["prompt_evidence"]["child_request_count"] == 1
    assert all(PRIVATE not in path.read_text() for path in (run / "report").rglob("*.json"))


def test_mixed_routes_keep_the_verdict_and_note_only_a_different_mix(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """Each trial and arm shows who served it. A mix that differs between the arms is a note, not a gap."""
    keys = [f"task:{arm}:{repeat}" for arm in ("baseline", "candidate") for repeat in (1, 2)]
    go, half, more = {"opencode_go": 4}, {"opencode_go": 2, "omp_pass": 2}, {"opencode_go": 1, "omp_pass": 1}
    listed = "opencode_go,omp_pass"

    def compare(name: str, counts: list[dict[str, int]]) -> tuple[Path, Report, dict]:
        run = tmp_path / name
        served = dict(zip(keys, counts, strict=False))
        comparison, rows, grade = panel(run, ["task"], direction="add", provider=listed, served=served)
        return run, comparison, generate(run, comparison, rows, grade)

    run, comparison, index = compare("different", [go, go, go, half])
    assert comparison["verdict"] == "unchanged" and comparison["eligibility"] == {}
    serving = comparison["serving"]
    assert serving["trials"] == dict(zip(keys, [go, go, go, half], strict=True))
    assert serving["arms"] == {"baseline": {"opencode_go": 8}, "candidate": {"omp_pass": 2, "opencode_go": 6}}
    assert "Different provider mixes" in serving["note"]
    assert index["serving"] == {"arms": serving["arms"], "note": serving["note"]}
    detail = json.loads((run / "report" / index["cases"][0]["detail"]).read_text())
    assert {trial["key"]: trial["requests_by_provider"] for trial in detail["trials"]} == serving["trials"]
    assert main(["compare", str(run)], legacy_gate=_REPORT["comparison_gate"]) == 0
    printed = capsys.readouterr().out
    assert "requests served, candidate: omp_pass 2, opencode_go 6" in printed and serving["note"] in printed

    # The same shares with other totals are one mix, and one arm without counts has none.
    assert "note" not in compare("equal", [half, half, more, more])[1]["serving"]
    partial = compare("partial", [half, go])[1]["serving"]
    assert "note" not in partial and partial["trials"][keys[2]] is None and partial["arms"]["candidate"] == {}
    assert "serving" not in compare("unrecorded", [])[1]


def test_disputed_tests_excuse_only_the_count_that_they_explain(tmp_path: Path) -> None:
    """A miss names each failure count that has an undisputed test, or that no failed test id explains."""
    kombu = "kombu-virtual-queue-dead-lettering"
    disputed = "t.unit.transport.virtual.test_dlx_ttl.test_queue_declare_stores_properties.test_ttl_stored_on_declare"
    mixed, extra, unapplied, unnamed = (
        f"{kombu}:{arm}:{repeat}" for arm in ("baseline", "candidate") for repeat in (1, 2)
    )

    def missed(feature: int, preservation: int, disputed: int, unapplied: int = 0) -> dict[str, float | None]:
        return {
            "passed": 0,
            "feature_failures": feature,
            "preservation_failures": preservation,
            "disputed_failures": disputed,
            "patch_apply_failed": unapplied,
        }

    run = tmp_path / "disputed"
    comparison, rows, grade = panel(
        run,
        [kombu],
        outcomes={
            mixed: missed(1, 1, 1),
            extra: missed(2, 0, 1),
            unapplied: missed(76, 1412, 0, 1),
            unnamed: missed(1, 0, 0),
        },
        failed_tests={
            mixed: {"f2p": [disputed], "p2p": ["keep.test"]},
            extra: {"f2p": [disputed, "other.test"], "p2p": []},
            unapplied: {"f2p": [], "p2p": []},
        },
    )
    [case] = generate(run, comparison, rows, grade)["cases"]
    trials = {trial["key"]: trial for trial in json.loads((run / "report" / case["detail"]).read_text())["trials"]}
    assert {key: trial["causes"] for key, trial in trials.items()} == {
        mixed: ["preservation_failures"],
        extra: ["feature_failures"],
        unapplied: ["feature_failures", "preservation_failures", "patch_apply_failed"],
        unnamed: ["feature_failures"],
    }
    assert trials[mixed]["metrics"]["patch"]["feature_failures"] == 1
    assert trials[mixed]["failures"]["original_tests"] == {"f2p": [disputed], "p2p": ["keep.test"]}


def test_test_setup_change_asks_for_a_patch_review_also_after_a_pass(tmp_path: Path) -> None:
    """A pass with a changed test setup file keeps its status, but tells the reader to read the patch first."""
    flagged, clean, missed = "case:candidate:1", "case:candidate:2", "other:candidate:1"
    run = tmp_path / "setup"
    comparison, rows, grade = panel(
        run,
        ["case", "other"],
        outcomes={
            flagged: {"test_setup_changes": 2},
            clean: {"test_setup_changes": 0},
            missed: {"feature_failures": 1, "test_setup_changes": 1},
        },
    )
    generate(run, comparison, rows, grade)
    trials = {
        trial["key"]: trial
        for path in (run / "report/cases").glob("*.json")
        for trial in json.loads(path.read_text())["trials"]
    }
    assert (trials[flagged]["status"], trials[flagged]["causes"]) == ("passed", [])
    assert trials[flagged]["metrics"]["patch"]["test_setup_changes"] == 2
    [review] = trials[flagged]["next_checks"]
    assert "Read the committed patch before you count a pass" in review
    assert trials[clean]["next_checks"] == []
    assert trials[missed]["causes"] == ["feature_failures"]
    assert len(trials[missed]["next_checks"]) == 2 and review in trials[missed]["next_checks"]


def test_case_without_a_check_is_marked_as_an_original_grade(tmp_path: Path) -> None:
    """The index and the case detail tell the next agent which passes no supplementary check confirmed."""
    suites = tmp_path / "evals/suites"
    suites.mkdir(parents=True)
    for name in ("flywheel_report.py", "worker_support.py"):
        shutil.copyfile(REPORT.with_name(name), suites / name)
    write(suites.parent / "coding_cases.json", {"checked": {"check": {}}, "screened": {}})
    run = tmp_path / "screen"
    comparison, rows, grade = panel(run, ["checked", "screened"])
    output = run / "report"
    output.mkdir()

    run_path(str(suites / "flywheel_report.py"))["write_report"](run, comparison, rows, grade, output)

    cases = {case["case"]: case for case in json.loads((output / "index.json").read_text())["cases"]}
    assert "note" not in cases["checked"]
    assert "no supplementary check" in cases["screened"]["note"]
    detail = json.loads((output / cases["screened"]["detail"]).read_text())
    assert detail["note"] == cases["screened"]["note"]


@pytest.mark.parametrize(
    ("before", "after", "counts"),
    [
        (["http"], ["http", "repl"], None),
        (["http", "repl"], ["http", "keep.test"], (0, 1)),
    ],
    ids=["no-false-veto", "no-hidden-loss"],
)
def test_disputed_tests_neither_raise_nor_hide_a_critical_loss(
    tmp_path: Path, before: list[str], after: list[str], counts: tuple[int, int] | None
) -> None:
    """Only undisputed preservation failures decide the promotion veto. The patch metrics keep the raw count."""
    anko = "anko-default-function-arguments"
    names = {"http": "github.com/mattn/anko/vm.Example_vmHttp", "repl": "github.com/mattn/anko.TestRunInteractive"}
    baseline, candidate = f"{anko}:baseline:1", f"{anko}:candidate:1"
    failed = {baseline: before, candidate: after}
    run = tmp_path / "disputed"
    comparison, rows, grade = panel(
        run,
        [anko, "other"],
        direction="add",
        outcomes={
            key: {"passed": float("keep.test" not in tests), "preservation_failures": len(tests)}
            for key, tests in failed.items()
        },
        failed_tests={
            key: {"f2p": [], "p2p": [names.get(test, test) for test in tests]} for key, tests in failed.items()
        },
    )
    index = generate(run, comparison, rows, grade)
    assessment = index["assessment"]
    assert [(event["baseline"], event["candidate"]) for event in assessment["critical_observations"]] == (
        [counts] if counts else []
    )
    assert assessment["critical_losses"] == (
        [{"metric": "preservation_failures", "trial": candidate}] if counts else []
    )
    assert assessment["critical_promotion_veto"] is bool(counts)
    assert assessment["status"] == ("critical_loss" if counts else "observed_only")
    detail = json.loads((run / "report/cases" / f"{anko}.json").read_text())
    trial = next(trial for trial in detail["trials"] if trial["key"] == candidate)
    assert trial["metrics"]["patch"]["preservation_failures"] == 2
    assert trial["causes"] == (["preservation_failures"] if counts else [])


@pytest.mark.parametrize(
    ("count", "expected_reason"),
    [(8, None), (3, "upper_bound_exceeds_tolerance")],
)
def test_removal_uses_independent_task_count_and_matched_aa(
    tmp_path: Path, count: int, expected_reason: str | None
) -> None:
    """Two repeats of all ties are not equivalent to twice as many independently executed tasks."""
    run, control = tmp_path / "remove", tmp_path / "unchanged"
    cases = [f"case-{i}" for i in range(count)]
    comparison, rows, grade = panel(run, cases)
    panel(control, cases, unchanged=True)
    write(run / "agent-report-control.json", {"run": "../unchanged"})
    assessment = generate(run, comparison, rows, grade)["assessment"]
    assert assessment["control"]["status"] == "matched"
    assert assessment["independent_task_units"] == count
    assert assessment["upper_95_task_loss"] == pytest.approx(1 - 0.05 ** (1 / count))
    assert assessment["status"] == ("inconclusive" if expected_reason else "within_tolerance")
    assert expected_reason in assessment["reasons"] if expected_reason else not assessment["reasons"]


def test_removal_with_a_different_control_admission_stays_inconclusive(tmp_path: Path) -> None:
    """An unchanged control with a different effective capacity cannot certify a removal."""
    run, control = tmp_path / "remove", tmp_path / "unchanged"
    cases = [f"case-{i}" for i in range(8)]
    comparison, rows, grade = panel(run, cases)
    panel(control, cases, unchanged=True, admission_cap=1)
    write(run / "agent-report-control.json", {"run": "../unchanged"})
    assessment = generate(run, comparison, rows, grade)["assessment"]
    assert assessment["status"] == "inconclusive"
    assert assessment["control"]["status"] == "unmatched_admission"


def test_removal_with_bad_prompt_binding_or_no_aa_never_claims_safety(tmp_path: Path) -> None:
    """A portable trial pass does not prove that the intended treatment rendered."""
    run = tmp_path / "remove"
    comparison, rows, grade = panel(run, [f"case-{i}" for i in range(8)], bad_evidence="case-0:candidate:1")
    assessment = generate(run, comparison, rows, grade)["assessment"]
    assert assessment["status"] == "inconclusive"
    assert {
        "unverified_or_unmatched_prompt_evidence",
        "matched_unchanged_control_required",
    } <= set(assessment["reasons"])


@pytest.mark.parametrize("direction", ["add", "remove"])
def test_unverified_prompt_report_stays_inconclusive_after_grade_reload(tmp_path: Path, direction: str) -> None:
    """Missing admission and prompt evidence produce the same report before and after reloading a grade."""
    run = tmp_path / direction
    comparison, rows, grade = panel(
        run, ["case-0", "case-1"], direction=direction, bad_evidence="case-0:candidate:1", admission_cap=None
    )
    index = generate(run, comparison, rows, grade)
    assert index["observed_verdict"] == "no verdict"
    assert index["assessment"]["status"] == "inconclusive"
    if direction == "add":
        assert index["assessment"]["matched_prompt_evidence"] is False
    assert {"unmatched_admission", "unverified_or_unmatched_prompt_evidence"} <= set(index["assessment"]["reasons"])
    grade["eligibility"] = comparison["eligibility"]
    [saved] = (run / "grades").glob("*.json")
    saved.write_text(json.dumps(grade, sort_keys=True))
    assert generate(run, compare_run(run), rows, json.loads(saved.read_text())) == index


@pytest.mark.parametrize("condition", ["tool_mismatch", "missing_admission", "mixed_admission", "legacy_receipt"])
def test_prompt_comparison_withholds_verdict_but_keeps_scores(tmp_path: Path, condition: str) -> None:
    """Saved prompt trials need matched tool and admission evidence before reporting an effect."""
    from paired_evals.cli import main

    root = tmp_path / "run"
    key = "case-0:candidate:1"
    comparison, rows, grade = panel(
        root,
        ["case-0", "case-1"],
        direction="add",
        tool_mismatch=key if condition == "tool_mismatch" else None,
        admission_cap=None if condition == "missing_admission" else 2,
        other_admission=key if condition == "mixed_admission" else None,
        receipt_version=1 if condition == "legacy_receipt" else 2,
    )
    assert generate(root, comparison, rows, grade)["observed_verdict"] == "no verdict"
    assert comparison["primary"] is not None and comparison["primary"]["gain"] == 0
    gate = run_path(str(REPORT.with_name("cli.py")))["_legacy_gate"]
    assert main(["compare", str(root), "--json"], legacy_gate=gate) == 2


@pytest.mark.parametrize("drift", ["prompt", "controller"])
def test_legacy_measured_cost_and_unbound_earlier_attempt(tmp_path: Path, drift: str) -> None:
    """The selected clean records own measured cost; stale earlier attempts cannot add to it."""
    root = tmp_path / "run"
    key = "case-0:candidate:1"
    comparison, rows, grade = panel(
        root,
        ["case-0"],
        legacy_cost=True,
        recovery=key,
        earlier_drift=drift,
    )
    index = generate(root, comparison, rows, grade)
    assert index["savings"]["measured"]["billed_usd"]["candidate"]["total"] == 0.2
    assert index["savings"]["all_attempts"]["billed_usd"]["candidate"]["total"] is None
    case = json.loads((root / "report/cases/case-0.json").read_text())
    trial = next(row for row in case["trials"] if row["key"] == key)
    assert trial["retained_attempts"][0]["accounting_ref"] is None
    assert trial["retained_attempts"][0]["accounting"]["billed_usd"] is None


@pytest.mark.parametrize(
    ("message", "kind"),
    [
        ("Throttled('provider quota exhausted')", "provider_quota"),
        ("EvalsError('coding native subject was not measured (exit 68)')", "subject"),
        ("guidance invalid access-only snapshot; export one account for the selected provider", "auth_snapshot"),
        ("CloudTrialError('task')", "cloud_task"),
        ("task: the task stopped with exit code 137, private text", "cloud_task"),
        ("TrialFailure('unrecognized_internal_label')", "unknown"),
    ],
)
def test_log_cause_decoder_recognizes_only_bounded_producer_signals(message: str, kind: str) -> None:
    """Historical Inspect envelopes are classified without copying their error strings."""
    assert _REPORT["_reason"](message) == kind


def test_removal_with_noisy_aa_does_not_treat_cancelled_repeat_flips_as_ties(tmp_path: Path) -> None:
    """A tied control mean can conceal volatility that exceeds the predeclared loss tolerance."""
    run, control = tmp_path / "remove", tmp_path / "unchanged"
    cases = [f"case-{i}" for i in range(8)]
    comparison, rows, grade = panel(run, cases)
    panel(
        control,
        cases,
        unchanged=True,
        outcomes={"case-0:candidate:1": {"passed": 0}, "case-0:baseline:2": {"passed": 0}},
    )
    write(run / "agent-report-control.json", {"run": "../unchanged"})
    assessment = generate(run, comparison, rows, grade)["assessment"]
    assert assessment["control"]["repeat_deltas"]["case-0"] == [-1, 1]
    assert assessment["status"] == "inconclusive"
    assert assessment["reasons"] == ["unchanged_noise_not_bounded_by_tolerance"]


@pytest.mark.parametrize("direction", ["add", "remove"])
def test_guidance_critical_behavior_loss_vetoes_even_when_acceptance_passes(tmp_path: Path, direction: str) -> None:
    """Record a consent failure separately from patch acceptance and cite the private ordered events."""
    run = tmp_path / "guidance"
    before, after = "approval-required:baseline:1", "approval-required:candidate:1"
    comparison, rows, grade = panel(
        run,
        ["approval-required", "fix-request", "no-approval-needed"],
        direction=direction,
        guidance=True,
        outcomes={before: {"approval-before-change": 1}, after: {"passed": 0, "approval-before-change": 0}},
    )
    index = generate(run, comparison, rows, grade)
    assessment = index["assessment"]
    assert assessment["status"] == "critical_loss"
    assert assessment["critical_losses"] == [{"metric": "approval-before-change", "trial": after}]
    # approval-required and fix-request share the underlying discounted-line-total task.
    if direction == "remove":
        assert assessment["independent_task_units"] == 2
    detail = json.loads((run / "report" / index["cases"][0]["detail"]).read_text())
    trial = next(trial for trial in detail["trials"] if trial["key"] == after)
    assert trial["metrics"]["acceptance"]["acceptance_resolved"] == 1
    assert trial["metrics"]["behavior"]["approval-before-change"] == 0
    assert (run / trial["trace"]["guidance_events"]["path"]).is_file()


@pytest.mark.parametrize(
    ("guidance", "unchanged", "eligible", "expected"),
    [
        (True, False, True, "critical_loss"),
        (False, False, True, "critical_loss"),
        (True, False, False, "inconclusive"),
        (True, True, True, "observed_only"),
    ],
)
def test_critical_observation_does_not_depend_on_baseline_review(
    tmp_path: Path,
    guidance: bool,
    unchanged: bool,
    eligible: bool,
    expected: str,
) -> None:
    """Retain asymmetric violations, but do not attribute A/A or unverified effects to treatment."""
    root = tmp_path / "run"
    metric = "approval-before-change" if guidance else "confirmed_solution_lookup"
    key = "case-0:candidate:1"
    control = "case-0:baseline:1"
    comparison, rows, grade = panel(
        root,
        ["case-0", "case-1"],
        direction="add",
        unchanged=unchanged,
        guidance=guidance,
        bad_evidence=None if eligible else key,
        outcomes={control: {metric: 1 if unchanged else None}, key: {metric: 0 if guidance else 1}},
    )
    assessment = generate(root, comparison, rows, grade)["assessment"]
    assert assessment["status"] == expected
    assert [event["metric"] for event in assessment["critical_observations"]] == [metric]
    assert bool(assessment["critical_losses"]) == (expected == "critical_loss")
    assert assessment["critical_promotion_veto"] is not unchanged
