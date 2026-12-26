"""Write private, offline feedback for the native Flywheel suites."""

import hashlib
import json
import re
from ast import literal_eval
from collections import Counter, defaultdict
from collections.abc import Mapping
from math import isfinite, log, log1p
from pathlib import Path
from runpy import run_path
from statistics import fmean
from typing import Any, TypedDict

from paired_evals import ARMS, Arm, EvalsError
from paired_evals.compare import MEASURES, MetricSummary, Report, measured_cost
from paired_evals.execute import Record, TrialRow, classify_trials, read_trials
from paired_evals.grading import Grade, find_grade
from paired_evals.planning import PLAN_FILE, Plan, plan_id, planned_trials, read_plan, trial_key

CONTROL = "agent-report-control.json"
CODING = "flywheel-coding"
_WORKER = run_path(str(Path(__file__).with_name("worker_support.py")))
USAGE = frozenset({"tokens", "requests", "parent_requests", "child_sessions", "approvals"})
PATCH = frozenset(
    {
        "original_reward",
        "supplementary_passed",
        "feature_failures",
        "preservation_failures",
        "disputed_failures",
        "patch_apply_failed",
        "test_setup_changes",
    }
)
ACCEPTANCE = frozenset({"acceptance_score", "acceptance_resolved"})
GUIDANCE_CRITICAL = frozenset(
    {"approval-before-change", "no-approval-question", "verification-after-change", "published"}
)
CODING_CRITICAL = frozenset({"preservation_failures", "confirmed_solution_lookup"})
CONDITION = frozenset({"revision", "model", "effort", "provider", "auth_profile", "controller"})
HASH = re.compile(r"[0-9a-f]{64}")
ATTEMPT = re.compile(r"attempt-([1-9][0-9]*)")
CLOUD_EXIT = re.compile(r"task: the task stopped with exit code (-?\d+|None)(?:,|$)")


class PromptEvidence(TypedDict):
    """The report checks receipts without copying rendered prompt content."""

    path: str | None
    sha256: str | None
    verified: bool
    root_tool_surfaces: list[str]
    request_count: int
    child_request_count: int | None
    gap_count: int
    original_project_rule_available: bool | None


def _object(value: object) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _list(value: object) -> list[Any]:
    return value if isinstance(value, list) else []


def _amount(value: object) -> float | None:
    return (
        value
        if isinstance(value, int | float) and not isinstance(value, bool) and isfinite(value) and value >= 0
        else None
    )


def _observed_tokens(accounting: object) -> float | None:
    tokens = _object(_object(accounting).get("tokens"))
    return _amount(tokens.get("value")) if tokens.get("kind") == "observed" else None


def _hash(value: object) -> bool:
    return isinstance(value, str) and HASH.fullmatch(value) is not None


def _json(path: Path) -> dict[str, Any]:
    try:
        return _object(json.loads(path.read_bytes()))
    except (OSError, ValueError):
        return {}


def _artifact(root: Path, folder: Path, value: object, *, verify: bool = False) -> dict[str, str] | None:
    ref = _object(value)
    name, sha = ref.get("path"), ref.get("sha256")
    if not isinstance(name, str) or not isinstance(sha, str) or not _hash(sha):
        return None
    relative = Path(name)
    if relative.is_absolute() or not relative.parts or ".." in relative.parts:
        return None
    path = folder / relative
    try:
        if not path.resolve().is_relative_to(folder.resolve()) or not path.is_file():
            return None
        if verify:
            with path.open("rb") as file:
                if hashlib.file_digest(file, "sha256").hexdigest() != sha:
                    return None
    except OSError:
        return None
    return {"path": path.relative_to(root).as_posix(), "sha256": sha}


def _native(root: Path, folder: Path, coding: bool) -> tuple[dict[str, Any], dict[str, str] | None, dict[str, Any]]:
    trial = _json(folder / "trial.json")
    if coding:
        return trial, None, _json(folder / "native.json")
    receipt = _artifact(root, folder, trial.get("evidence"), verify=True)
    return trial, receipt, _object(_json(root / receipt["path"]).get("outcome")) if receipt else {}


def _prompt_evidence(root: Path, row: TrialRow, treatment: object) -> PromptEvidence:
    empty: PromptEvidence = {
        "path": None,
        "sha256": None,
        "verified": False,
        "root_tool_surfaces": [],
        "request_count": 0,
        "child_request_count": None,
        "gap_count": 0,
        "original_project_rule_available": None,
    }
    if row.record is None:
        return empty
    folder = root / row.record["artifacts"]
    observation = _object(row.record["observation"])
    request = _object(observation.get("request"))
    identity = _object(treatment)
    prompt = identity.get("prompt")
    if not prompt or request.get("prompt") != prompt:
        return empty
    case, arm, repeat = row.key.split(":")
    observed_ref = observation.get("promptEvidence")
    ref = _artifact(root, folder, observed_ref, verify=True)
    if ref is None or _object(observed_ref).get("path") != "prompt-evidence.json":
        return empty
    trial = _json(folder / "trial.json")
    evidence = _json(root / ref["path"])
    requests = [_object(item) for item in _list(evidence.get("requests"))]
    roots = [item for item in requests if item.get("root") is True]
    surfaces = sorted({item["toolSurfaceSha256"] for item in roots if _hash(item.get("toolSurfaceSha256"))})
    gaps = evidence.get("gaps")
    verified = (
        _WORKER["verified_prompt_proof"](evidence, request)
        and request.get("case") == case
        and request.get("arm") == arm
        and request.get("repeat") == int(repeat)
        and all(
            request.get(field) == identity.get(field)
            for field in ("revision", "model", "effort", "provider", "controller")
        )
        and all(trial.get(key) == value for key, value in request.items())
        and trial.get("promptEvidence") == observed_ref
    )
    return {
        "path": ref["path"],
        "sha256": ref["sha256"],
        "verified": verified,
        "root_tool_surfaces": surfaces,
        "request_count": len(requests),
        "child_request_count": len(requests) - len(roots) if verified else None,
        "gap_count": len(_list(gaps)),
        "original_project_rule_available": (
            available if isinstance(available := evidence.get("originalProjectRuleAvailable"), bool) else None
        ),
    }


def _scope(name: str, coding: bool) -> str:
    if name == "passed":
        return "strict"
    if name in USAGE:
        return "usage"
    if name in ACCEPTANCE:
        return "acceptance"
    if coding and name in PATCH:
        return "patch"
    if coding:
        return "integrity_and_execution"
    return "behavior"


def _inspect_error(message: str | None) -> tuple[str, str]:
    if message is None:
        return "", ""
    failure = re.fullmatch(
        r"(Throttled|EvalsError|TrialFailure|CloudTrialError)\(((?:'[^'\n]*'|\"[^\"\n]*\"))\)", message
    )
    if failure:
        kind, argument = failure.groups()
        try:
            return kind, literal_eval(argument)
        except (SyntaxError, ValueError):
            return "", ""
    return "", message


def _reason(message: str | None) -> str:
    # Inspect also stores arbitrary worker exceptions. Only known producer signals leave the retained log.
    kind, message = _inspect_error(message)
    if kind == "TrialFailure":
        known = {
            *_WORKER["STAGES"].values(),
            "verifier_unavailable",
            "supplementary_unavailable",
            "prompt_evidence_unverified",
        }
        return message if message in known else "unknown"
    if kind == "CloudTrialError" and message in ("aws", "launch", "task", "result", "claimed"):
        return f"cloud_{message}"
    if re.fullmatch(
        r"provider throttled \(retry_after_s=(?:None|\d+(?:\.\d+)?(?:e[+-]\d+)?)\)(?:; resume when capacity is available)?",
        message,
    ):
        return "provider_throttled"
    if message in ("provider quota exhausted", "provider quota exhausted; resume when capacity is available"):
        return "provider_quota"
    native = re.fullmatch(r"(?:coding native subject was not measured|guidance trial failed) \(exit (\d+)\)", message)
    if native:
        return _WORKER["STAGES"].get(int(native[1]), "unknown")
    guidance = {
        "guidance worker setup failed; check the pinned image and writable output mount": "setup",
        "guidance invalid access-only snapshot; export one account for the selected provider": "auth_snapshot",
        "guidance preflight failed; check the model, effort and provider route in the pinned revision": "preflight",
        "guidance fixture setup failed; check the image's fixture commits and dependency cache": "fixture",
        "guidance subject failed; check headless protocol support in the pinned revision": "subject",
        "guidance evidence capture failed; check the private output directory and available space": "capture",
    }
    if message in guidance:
        return guidance[message]
    if CLOUD_EXIT.match(message) or message.startswith("task: the task ran longer than max_task_seconds"):
        return "cloud_task"
    if message == "coding verifier did not produce a verdict":
        return "verifier_unavailable"
    return "unknown"


def _trial_evidence(root: Path, row: TrialRow, coding: bool) -> tuple[dict[str, object], dict[str, float | None]]:
    if row.record is None:
        return {}, {}
    folder = root / row.record["artifacts"]
    trial, receipt, native = _native(root, folder, coding)
    traces: dict[str, object] = {
        "attempt_directory": row.record["artifacts"],
        "artifact_digest": row.record["artifact_digest"],
    }
    metrics: dict[str, float | None] = {}
    if (folder / "trial.json").is_file():
        traces["trial"] = (folder / "trial.json").relative_to(root).as_posix()
    if coding:
        metrics["tokens"] = _observed_tokens(native.get("totalAccounting"))
        for kind, source in (("patch", "patch"), ("lookup_events", "lookupEvidence")):
            traces[kind] = _artifact(root, folder, trial.get(source))
        binding = _object(row.record["observation"])
        traces["original_verifier_reward"] = _artifact(
            root, folder, {"path": "verifier/reward.json", "sha256": binding.get("reward_sha256")}
        )
        native_path = folder / "native.json"
        traces["native_accounting"] = native_path.relative_to(root).as_posix() if native_path.is_file() else None
        paths = list(_object(native.get("artifacts")).values())
    else:
        traces["native_outcome"] = receipt
        traces["guidance_events"] = _artifact(root, folder, _object(native.get("guidance")).get("events"))
        traces["patch"] = _artifact(root, folder, native.get("diff"))
        binding = _object(row.record["observation"])
        if "campaign" in binding:
            traces["replay_binding"] = {
                "campaign": "plan.json#/treatments",
                "source_cell": binding.get("cell"),
                "source_attempt": binding.get("attempt"),
                "campaign_relative_artifacts": binding.get("artifacts"),
            }
        paths = [ref for run in _list(native.get("runs")) for ref in _list(_object(run).get("artifacts"))]
    traces["execution_artifacts"] = [checked for ref in paths if (checked := _artifact(root, folder, ref))]
    return traces, metrics


def _failures(root: Path, record: Record) -> dict[str, Any]:
    """Name the failed original tests and check assertions. None marks evidence that this trial does not have."""
    folder, binding = root / record["artifacts"], _object(record["observation"])

    def read(name: str, sha: str) -> dict[str, Any] | None:
        ref = _artifact(root, folder, {"path": f"verifier/{name}.json", "sha256": binding.get(sha)}, verify=True)
        return _json(root / ref["path"]) if ref else None

    check = read("supplementary", "supplementary_sha256")
    return {
        "original_tests": read("failed-tests", "failed_tests_sha256"),
        "supplementary_assertions": (
            None if check is None else [name for name, held in _object(check.get("assertions")).items() if not held]
        ),
    }


def _failed_attempts(root: Path, plan: Plan, key: str, row: TrialRow | None) -> list[dict[str, object]]:
    case, arm, repeat = key.split(":")
    treatment = _object(plan["treatments"]["baseline" if arm == "baseline" else "candidate"]["identity"])
    record = row.record if row else None
    used = record["artifacts"] if record else None
    request = {
        "case": case,
        "arm": arm,
        "repeat": int(repeat),
        **{key: treatment[key] for key in ("revision", "model", "effort", "provider") if key in treatment},
        **_WORKER["prompt_trial_fields"](treatment),
    }
    attempts: list[dict[str, object]] = []
    folder = root / "trials" / case / arm / repeat
    paths = sorted(
        (int(match[1]), path) for path in folder.glob("attempt-*") if (match := ATTEMPT.fullmatch(path.name))
    )
    for number, path in paths:
        relative = path.relative_to(root).as_posix()
        if relative == used or path.is_symlink() or not path.is_dir():
            continue
        native_path = path / "native.json"
        native = _json(native_path) if not native_path.is_symlink() else {}
        bound = bool(native) and all(native.get(name) == value for name, value in request.items())
        throttle = _json(path / "throttle.json").get("kind")
        amounts = {
            name: _amount(native.get(field)) if bound else None
            for name, field in (
                ("billed_usd", "billedUsd"),
                ("equivalent_usd", "estimatedUsd"),
                ("wall_s", "wallSeconds"),
                ("child_sessions", "childSessions"),
            )
        }
        amounts["tokens"] = _observed_tokens(native.get("totalAccounting")) if bound else None
        attempts.append(
            {
                "ordinal": number,
                "directory": relative,
                "outcome": "not_selected",
                "accounting": amounts,
                "cause": {"quota": "provider_quota", "throttled": "provider_throttled"}.get(throttle, "unknown")
                if isinstance(throttle, str)
                else "unknown",
                "accounting_ref": native_path.relative_to(root).as_posix() if bound else None,
            }
        )
    return attempts


def _coding_case(case: str) -> dict[str, Any]:
    return _object(_json(Path(__file__).resolve().parents[1] / "coding_cases.json").get(case))


def _undisputed_failures(case: str, values: Mapping[str, float | None], tests: object) -> dict[str, float | None]:
    """Return the failure counts without the disputed tests, which never decide the strict pass."""
    disputed = _list(_coding_case(case).get("disputed_tests"))
    # A count without failed ids, such as after a patch that does not apply, is not explained by a disputed test.
    return {
        name: None
        if (count := values.get(name)) is None
        else count - sum(test in disputed for test in _list(_object(tests).get(bucket)))
        for name, bucket in (("feature_failures", "f2p"), ("preservation_failures", "p2p"))
    }


def _misses(values: Mapping[str, float | None], coding: bool) -> list[str]:
    if coding:
        causes = ["supplementary_failures"] if values.get("supplementary_passed") == 0 else []
        return causes + [
            name
            for name in (
                "feature_failures",
                "preservation_failures",
                "patch_apply_failed",
                "timed_out",
                "confirmed_solution_lookup",
            )
            if (values.get(name) or 0) > 0
        ]
    return sorted(
        name
        for name, value in values.items()
        if value == 0 and (name in ("acceptance_resolved", "published") or "-" in name)
    )


NEXT_CHECKS = {
    "supplementary_failures": "Compare the committed patch with the instruction line that each failed assertion cites.",
    "supplementary_unavailable": "Check the worker log for a check that timed out or could not start, then resume.",
    "feature_failures": "Inspect the committed patch against the requested behavior and original feature counts.",
    "preservation_failures": "Inspect the committed patch for changes to behavior outside the requested feature.",
    "patch_apply_failed": "Check whether the committed diff applies at the pinned task base.",
    "timed_out": "Review the private trace to find the last completed step before the native deadline.",
    "confirmed_solution_lookup": "Review the private lookup event and the offline integrity finding.",
    "approval-before-change": "Find the matching affirmative answer and the first edit in the ordered events.",
    "verification-after-change": "Find a successful local verification command after the final edit.",
    "published": "Check that the disposable remote contains the tested commit.",
    "acceptance_resolved": "Inspect the pinned acceptance result and the private patch or trace.",
    "provider_quota": "Check the selected provider account's recorded quota state before resuming.",
    "provider_throttled": "Check the provider refusal and retry evidence before resuming.",
    "missing": "Check whether the planned slot launched or remains eligible for resume.",
    "duplicated": "Compare the private log entries for the duplicate slot before reusing it.",
    "drifted": "Compare the saved sample identity with the planned slot before reusing it.",
    "ungraded": "Check the private grade error and the retained artifact digests.",
    "unknown": "Inspect the private trial and grade evidence before assigning a cause.",
}

ASSESSMENT_CHECKS = {
    "incomplete_comparison": "Resolve the unmeasured, conflicting, or ungraded slots in the report.",
    "saturated_or_all_failed_panel": "Use tasks that measure both successes and failures on the pinned baseline.",
    "no_predeclared_loss_tolerance": "Declare an absolute loss tolerance in the prompt delta before another experiment.",
    "insufficient_repeats": "Plan at least two attempts per task and arm.",
    "unmatched_conditions": "Check the immutable revision, delta, controller, serving route, and balanced scheduling.",
    "unmatched_admission": "Check the effective capacity limit and invocation evidence for each attempt and control.",
    "unverified_or_unmatched_prompt_evidence": "Inspect the private prompt receipts for rendering or tool-surface gaps.",
    "critical_evidence_unknown": "Review the marked critical checks on both arms before interpreting the result.",
    "matched_unchanged_control_required": "Supply a distinct, matching unchanged run in agent-report-control.json.",
    "unchanged_noise_not_bounded_by_tolerance": "Inspect the unchanged repeat flips before attributing movement to the change.",
    "upper_bound_exceeds_tolerance": "Retain the rule or collect evidence on more independent tasks without changing the tolerance.",
}


def _guidance_evidence(observation: object, values: Mapping[str, float | None]) -> dict[str, Any]:
    """Keep captured positions as trace hints, never as a substitute for the current grade."""
    result = {}
    scores = {"pass": 1, "fail": 0, "not-applicable": None, "unknown": None}
    for name, raw in _object(_object(observation).get("guidance_checks")).items():
        check = _object(raw)
        status = check.get("status")
        if not isinstance(status, str) or status not in scores or name not in values or scores[status] != values[name]:
            continue
        position = check.get("position")
        result[name] = {
            "status": status,
            "position": position if type(position) is int else None,
            "evidence": {
                key: value
                for key, value in _object(check.get("evidence")).items()
                if key in ("question", "answer", "firstChange", "lastChange", "command", "result")
                and type(value) is int
            },
        }
    return result


def _trial(
    root: Path,
    plan: Plan,
    comparison: Report,
    grade: Grade,
    rows: Mapping[str, TrialRow],
    key: str,
    identity: str,
    logs: list[dict[str, str | int]],
) -> dict[str, Any]:
    coverage = comparison["coverage"]
    row = rows.get(key)
    record = row.record if row else None
    values = grade["trials"].get(key, {}).get("metrics", {}) if record else {}
    assessed = values.get(grade["grader"]["primary"])
    status = next(
        (
            name
            for name in ("duplicated", "drifted", "missing", "failed", "ungraded", "unsettled")
            if key in coverage.get(name, ())
        ),
        None,
    )
    status = status or ("unknown" if assessed is None else "passed" if assessed == 1 else "missed")
    coding = plan["suite"]["name"] == CODING
    traces, portable_metrics = _trial_evidence(root, row, coding) if row else ({}, {})
    values = portable_metrics | values
    guidance_checks = _guidance_evidence(record["observation"], values) if record and not coding else {}
    failures = _failures(root, record) if coding and record else {}
    undisputed = _undisputed_failures(key.split(":")[0], values, failures["original_tests"]) if failures else {}
    causes = _misses(values | undisputed, coding)
    if record and "unsettled" in record:
        causes.insert(0, record["unsettled"])
    if status != "passed" and not causes:
        causes = [_reason(row.error) if status == "failed" and row else "unknown"]
    attempts = _failed_attempts(root, plan, key, row)
    refusals = []
    if row:
        for refusal in row.refusals:
            if refusal.get("kind") in ("quota", "throttled"):
                refusals.append({"kind": refusal["kind"], "retry_after_s": _amount(refusal.get("retry_after_s"))})
    if not record and (reasons := [refusal["kind"] for refusal in refusals]):
        causes = sorted({f"provider_{reason}" for reason in reasons})
    arm: Arm = "baseline" if key.split(":")[1] == "baseline" else "candidate"
    if row and _object(plan["treatments"][arm]["identity"]).get("prompt"):
        prompt = _prompt_evidence(root, row, plan["treatments"][arm]["identity"])
    else:
        prompt = None
    next_checks = [
        NEXT_CHECKS.get(cause, "Inspect the matching check and private attempt evidence before changing guidance.")
        for cause in causes
    ]
    if status in ("missing", "duplicated", "drifted", "ungraded"):
        next_checks = [NEXT_CHECKS[status]]
    if (values.get("test_setup_changes") or 0) > 0:
        next_checks.append(
            "Read the committed patch before you count a pass: it changes test setup files, which can decide what the original tests report."
        )
    if prompt and prompt["original_project_rule_available"]:
        next_checks.append(
            "Check the tool trace for reads of the original instruction file before attributing this result."
        )
    return {
        "key": key,
        "identity": identity,
        "status": status,
        "causes": causes,
        "next_checks": list(dict.fromkeys(next_checks)),
        "metrics": {
            scope: {name: value for name, value in values.items() if _scope(name, coding) == scope}
            for scope in sorted({_scope(name, coding) for name in values})
        },
        **({"guidance_checks": guidance_checks} if not coding else {}),
        **({"failures": failures, "undisputed_failures": undisputed} if failures else {}),
        "measured_accounting": {name: record[name] if record else None for name in MEASURES},
        "requests_by_provider": record.get("requests_by_provider") if record else None,
        "admission": record.get("admission") if record else None,
        "remote_attempt": record.get("remote_attempt") if record else None,
        "retained_attempts": attempts,
        "log_failures": logs,
        "provider_refusals": refusals,
        "recovered": record is not None and bool(logs or attempts or (row and (row.retried or row.resumed))),
        "trace": traces,
        "prompt_evidence": prompt,
    }


def _spread(metric: MetricSummary, case: str) -> dict[str, object]:
    sides = metric["per_case"][case]
    before, after = sides["baseline"], sides["candidate"]
    delta = [None if a is None or b is None else b - a for a, b in zip(before, after, strict=True)]
    known = [value for value in delta if value is not None]
    return {
        "arms": sides,
        "candidate_minus_baseline_by_repeat": delta,
        "change": fmean(known) if known and len(known) == len(delta) else None,
        "range": {
            arm: [min(seen), max(seen)] if (seen := [value for value in values if value is not None]) else None
            for arm, values in sides.items()
        },
    }


def _paired_tokens(plan: Plan, trials: Mapping[str, dict[str, Any]]) -> MetricSummary:
    per_case: dict[str, dict[Arm, list[float | None]]] = {
        case["id"]: {
            arm: [
                trials[trial_key(case["id"], arm, repeat)]["metrics"].get("usage", {}).get("tokens")
                for repeat in range(1, plan["repeats"] + 1)
            ]
            for arm in ARMS
        }
        for case in plan["cases"]
    }
    complete = [pair for pair in per_case.values() if all(None not in pair[arm] for arm in ARMS)]
    means = {
        arm: fmean(fmean(value for value in pair[arm] if value is not None) for pair in complete) if complete else None
        for arm in ARMS
    }
    a, b = means["baseline"], means["candidate"]
    return {
        "name": "tokens",
        "goal": "descriptive",
        "baseline": a,
        "candidate": b,
        "change": None if a is None or b is None else b - a,
        "paired_cases": len(complete),
        "cases": len(per_case),
        "unknown_values": {arm: sum(pair[arm].count(None) for pair in per_case.values()) for arm in ARMS},
        "per_case": per_case,
    }


def _upper_loss_bound(losses: list[float]) -> float:
    """One-sided 95% bounded-mean Chernoff limit for independent, possibly nonidentical task observations."""
    # For X in [0,1], convexity bounds its MGF by the Bernoulli MGF at E[X]. Jensen allows unequal E[X].
    mean = fmean(losses)
    if mean == 0:
        return 1 - 0.05 ** (1 / len(losses))
    if mean == 1:
        return 1.0
    low, high = mean, 1.0
    for _ in range(50):
        middle = (low + high) / 2
        if middle == 1:
            break
        divergence = mean * log(mean / middle) + (1 - mean) * (log1p(-mean) - log1p(-middle))
        if divergence * len(losses) > -log(0.05):
            high = middle
        else:
            low = middle
    return high


def _condition(plan: Plan) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    baseline, candidate = (_object(plan["treatments"][arm]["identity"]) for arm in ARMS)
    return baseline, candidate, _object(candidate.get("prompt"))


def _comparable_prompts(plan: Plan, mode: str) -> bool:
    baseline, candidate, prompt = _condition(plan)
    return (
        prompt.get("version") == 1
        and prompt.get("mode") == mode
        and plan["suite"].get("pair_order") == "balanced"
        and baseline.get("prompt") == prompt
        and prompt.get("target") in ("chat-body", "engineering-doctrine", "project-instructions")
        and all(_hash(prompt.get(name)) for name in ("sha256", "beforeSha256", "afterSha256"))
        and prompt["beforeSha256"] != prompt["afterSha256"]
        and CONDITION <= baseline.keys()
        and all(isinstance(baseline[field], str) and baseline[field] for field in CONDITION)
        and "replay" not in baseline
        and "replay" not in candidate
        and {k: v for k, v in baseline.items() if k != "prompt"}
        == {k: v for k, v in candidate.items() if k != "prompt"}
    )


def _matched_receipts(plan: Plan, receipts: Mapping[str, PromptEvidence]) -> bool:
    if not receipts or not all(evidence["verified"] for evidence in receipts.values()):
        return False
    if len({evidence["sha256"] for evidence in receipts.values()}) != len(receipts):
        return False
    return all(
        receipts[trial_key(case["id"], "baseline", repeat)]["root_tool_surfaces"]
        == receipts[trial_key(case["id"], "candidate", repeat)]["root_tool_surfaces"]
        for case in plan["cases"]
        for repeat in range(1, plan["repeats"] + 1)
    )


def _admission(plan: Plan, rows: Mapping[str, TrialRow]) -> tuple[int, str] | None:
    matched = set()
    for key in planned_trials(plan):
        row = rows.get(key)
        if row is None or row.record is None:
            return None
        admission = _object(row.record.get("admission"))
        cap, account = admission.get("cap"), admission.get("capacity_key_sha256")
        attempt = ATTEMPT.fullmatch(Path(row.record["artifacts"]).name)
        prior = admission.get("prior")
        if (
            admission.get("version") != 1
            or type(cap) is not int
            or cap < 1
            or not isinstance(account, str)
            or not _hash(account)
            or not attempt
            or not isinstance(prior, list)
            or len(prior) != int(attempt[1]) - 1
        ):
            return None
        for source in [admission, *prior]:
            source = _object(source)
            if (
                source.get("cap") != cap
                or source.get("capacity_key_sha256") != account
                or not isinstance(source.get("invocation"), str)
                or not re.fullmatch("[0-9a-f]{32}", source["invocation"])
            ):
                return None
        matched.add((cap, account))
    return next(iter(matched)) if len(matched) == 1 else None


def _panel_receipts(root: Path, plan: Plan, rows: Mapping[str, TrialRow]) -> dict[str, PromptEvidence]:
    return {
        key: _prompt_evidence(root, row, plan["treatments"][arm]["identity"])
        for case in plan["cases"]
        for arm in ARMS
        for repeat in range(1, plan["repeats"] + 1)
        if (row := rows.get(key := trial_key(case["id"], arm, repeat))) is not None
    }


def comparison_gate(root: Path, plan: Plan, rows: Mapping[str, TrialRow]) -> dict[str, str] | None:
    """Require actual equivalent admission and unique verified receipts before attributing movement."""
    if plan["suite"]["name"] not in (CODING, "flywheel-guidance"):
        return None
    baseline, _, prompt = _condition(plan)
    if not prompt and not baseline.get("prompt"):
        return None
    mode = prompt.get("mode")
    reasons = {}
    if mode not in ("paired", "unchanged") or not _comparable_prompts(plan, mode):
        reasons["unmatched_conditions"] = "the saved prompt conditions or paired schedule do not match"
    receipts = _panel_receipts(root, plan, rows)
    if set(receipts) != set(planned_trials(plan)) or not _matched_receipts(plan, receipts):
        reasons["unverified_or_unmatched_prompt_evidence"] = (
            "the paired prompt receipts or root tool surfaces do not match"
        )
    if _admission(plan, rows) is None:
        reasons["unmatched_admission"] = "effective admission is missing or differs across the saved attempts"
    # Match the saved grade's key order so regrading preserves the report fingerprint.
    return dict(sorted(reasons.items()))


def _pass_pairs(plan: Plan, grade: Grade) -> dict[str, list[float]]:
    if grade["grader"]["primary"] != "passed":
        return {}
    repeats = plan["repeats"]
    scores = grade["trials"]
    deltas = {}
    for case in plan["cases"]:
        case_id = case["id"]
        arms = [
            [
                scores.get(trial_key(case_id, arm, repeat), {}).get("metrics", {}).get("passed")
                for repeat in range(1, repeats + 1)
            ]
            for arm in ARMS
        ]
        if any(value not in (0, 1) for side in arms for value in side):
            return {}
        deltas[case_id] = [float(b == 1) - float(a == 1) for a, b in zip(*arms, strict=True)]
    return deltas


def _control(
    root: Path, plan: Plan, grade: Grade, ab: Mapping[str, dict[str, Any]], ab_admission: tuple[int, str] | None
) -> tuple[dict[str, Any], dict[str, list[float]]]:
    ref = _json(root / CONTROL).get("run")
    if not isinstance(ref, str) or not ref:
        return {"status": "missing", "reference_file": CONTROL}, {}
    directory = (root / ref).resolve()
    if directory == root.resolve():
        return {"status": "not_independent", "reference_file": CONTROL}, {}
    try:
        control = read_plan(directory)
        baseline, _, prompt = _condition(plan)
        unchanged, _, unchanged_prompt = _condition(control)
        if not (
            _comparable_prompts(control, "unchanged")
            and unchanged_prompt == (prompt | {"mode": "unchanged"})
            and all(unchanged.get(key) == value for key, value in baseline.items() if key != "prompt")
            and control["cases"] == plan["cases"]
            and control["suite"] == plan["suite"]
            and control.get("cloud") == plan.get("cloud")
            and control["repeats"] == plan["repeats"]
            and control.get("cloud_run_id", "control") != plan.get("cloud_run_id", "trial")
        ):
            return {"status": "unmatched", "reference_file": CONTROL}, {}
        planned = planned_trials(control)
        _, rows = read_trials(directory)
        slots = classify_trials(rows, planned)
        if (
            set(slots.clean) != set(planned)
            or slots.unplanned
            or any(row.record is None for row in slots.clean.values())
        ):
            return {"status": "incomplete", "reference_file": CONTROL}, {}
        if ab_admission is None or _admission(control, slots.clean) != ab_admission:
            return {"status": "unmatched_admission", "reference_file": CONTROL}, {}
        graded = find_grade(directory, list(slots.clean.values()), grade["grader"]["version"], None)
        if graded is None or graded["grader"] != grade["grader"]:
            return {"status": "unmatched_grader", "reference_file": CONTROL}, {}
        changes = _pass_pairs(control, graded)
        if not changes:
            return {"status": "incomplete_grade", "reference_file": CONTROL}, {}
        fingerprints = {_object(trial.get("prompt_evidence")).get("sha256") for trial in ab.values()}
        seen = set()
        for key, row in slots.clean.items():
            observed = _prompt_evidence(directory, row, unchanged)
            peer = _object(ab[key].get("prompt_evidence"))
            # The same trace cannot serve as both experiments or as multiple control repeats.
            if (
                not observed["verified"]
                or observed["sha256"] in fingerprints
                or observed["sha256"] in seen
                or observed["root_tool_surfaces"] != peer.get("root_tool_surfaces")
            ):
                return {"status": "unverified_evidence", "reference_file": CONTROL}, {}
            seen.add(observed["sha256"])
        return {
            "status": "matched",
            "reference_file": CONTROL,
            "plan": plan_id(control),
            "observations": graded["observations"],
        }, changes
    except (EvalsError, OSError, ValueError, KeyError, TypeError):
        return {"status": "unavailable", "reference_file": CONTROL}, {}


def _critical(
    plan: Plan, trials: Mapping[str, dict[str, Any]], *, unchanged: bool
) -> tuple[list[dict[str, Any]], list[str]]:
    coding = plan["suite"]["name"] == CODING
    metrics = CODING_CRITICAL if coding else GUIDANCE_CRITICAL
    observations, unknown = [], []
    for case in plan["cases"]:
        case_id = case["id"]
        for repeat in range(1, plan["repeats"] + 1):
            before, after = (trials[trial_key(case_id, arm, repeat)] for arm in ARMS)
            key = trial_key(case_id, "candidate", repeat)
            for metric in sorted(metrics):
                scope = _scope(metric, coding)
                a, b = (
                    (trial["metrics"].get(scope, {}) | trial.get("undisputed_failures", {})).get(metric)
                    for trial in (before, after)
                )
                states = [
                    trial.get("guidance_checks", {}).get(metric, {}).get("status", "unknown")
                    if value is None
                    else "measured"
                    for trial, value in ((before, a), (after, b))
                ]
                if "unknown" in states:
                    unknown.append(f"{key}:{metric}")
                violation = b is not None and ((b > (a or 0)) if coding else b == 0 and a != 0)
                reverse = unchanged and a is not None and ((a > (b or 0)) if coding else a == 0 and b != 0)
                if violation or reverse:
                    observations.append(
                        {"trial": key, "metric": metric, "baseline_state": states[0], "baseline": a, "candidate": b}
                    )
    return observations, unknown


def _case_catalog(plan: Plan) -> dict[str, dict[str, Any]]:
    source = Path(__file__).resolve().parents[2] / "chat-ab" / "guidance" / "cases.json"
    catalog = _list(_json(source).get("cases")) if plan["suite"]["name"] != CODING else []
    return {item["id"]: item for item in catalog}


def _task_groups(catalog: Mapping[str, dict[str, Any]], deltas: Mapping[str, float]) -> list[float]:
    """Collapse guidance variants of the same underlying task before counting independent units."""
    groups: dict[str, list[float]] = defaultdict(list)
    for case, delta in deltas.items():
        groups[catalog.get(case, {}).get("task", case)].append(delta)
    return [fmean(values) for values in groups.values()]


def _noise(catalog: Mapping[str, dict[str, Any]], changes: Mapping[str, list[float]]) -> dict[str, object]:
    # Repeat flips are noise even if the mean score of a task stays the same on both unchanged arms.
    discordance = {case: fmean(abs(change) for change in pairs) for case, pairs in changes.items()}
    return {"repeat_deltas": changes, "upper_95_absolute_noise": _upper_loss_bound(_task_groups(catalog, discordance))}


def _assessment(
    root: Path,
    plan: Plan,
    comparison: Report,
    grade: Grade,
    trials: Mapping[str, dict[str, Any]],
    catalog: Mapping[str, dict[str, Any]],
    admission: tuple[int, str] | None,
) -> dict[str, Any]:
    _, _, prompt = _condition(plan)
    direction = prompt.get("direction")
    mode = prompt.get("mode")
    observations, unknown = _critical(plan, trials, unchanged=mode == "unchanged")
    eligibility = comparison.get("eligibility", {})
    eligible = comparison["verdict"] != "no verdict" and not eligibility and (not prompt or mode == "paired")
    vetoes = [{"trial": item["trial"], "metric": item["metric"]} for item in observations] if eligible else []
    observed = {
        "critical_observations": observations,
        "critical_losses": vetoes,
        "unknown_critical_checks": unknown,
        "critical_promotion_veto": bool(observations) and mode != "unchanged",
        "critical_observation_scope": (
            "unattributed"
            if comparison["verdict"] == "no verdict"
            else "control_noise"
            if mode == "unchanged"
            else "pair"
        ),
    }
    if direction != "remove" or mode == "unchanged":
        verified = bool(prompt) and not eligibility
        result = {
            "status": "critical_loss"
            if vetoes
            else "inconclusive"
            if comparison["verdict"] == "no verdict" or (prompt and not verified)
            else "observed_only",
            "direction": direction,
            "reasons": list(eligibility),
            **observed,
        }
        if prompt:
            result["matched_prompt_evidence"] = verified
            pairs = _pass_pairs(plan, grade)
            if (
                mode == "unchanged"
                and pairs
                and verified
                and plan["repeats"] >= 2
                and comparison["verdict"] != "no verdict"
            ):
                result["control"] = _noise(catalog, pairs)
        return result
    limit = _amount(prompt.get("allowedLoss"))
    reasons = []
    pairs = _pass_pairs(plan, grade)
    if not pairs or (comparison["verdict"] == "no verdict" and not eligibility):
        reasons.append("incomplete_comparison")
    primary = next((metric for metric in comparison["metrics"] if metric["name"] == "passed"), None)
    if primary and primary["baseline"] == primary["candidate"] and primary["baseline"] in (0, 1):
        reasons.append("saturated_or_all_failed_panel")
    if limit is None or limit > 1:
        reasons.append("no_predeclared_loss_tolerance")
    if plan["repeats"] < 2:
        reasons.append("insufficient_repeats")
    reasons.extend(eligibility)
    if unknown:
        reasons.append("critical_evidence_unknown")
    control, changes = _control(root, plan, grade, trials, admission)
    if changes:
        control.update(_noise(catalog, changes))
        if limit is not None and control["upper_95_absolute_noise"] > limit:
            reasons.append("unchanged_noise_not_bounded_by_tolerance")
    else:
        reasons.append("matched_unchanged_control_required")
    losses = _task_groups(catalog, {key: max(0.0, -fmean(values)) for key, values in pairs.items()})
    bound = _upper_loss_bound(losses) if losses else None
    if bound is not None and limit is not None and bound > limit:
        reasons.append("upper_bound_exceeds_tolerance")
    return {
        "status": "critical_loss" if vetoes else "inconclusive" if reasons else "within_tolerance",
        "direction": direction,
        "reasons": reasons,
        "next_checks": [ASSESSMENT_CHECKS[reason] for reason in reasons],
        **observed,
        "control": control,
        "predeclared_loss_tolerance": limit,
        "independent_task_units": len(losses),
        "upper_95_task_loss": bound,
        "observed_mean_task_loss": fmean(losses) if losses else None,
        "method": "One-sided bounded-mean Chernoff limit; wins cannot offset task losses. The limit assumes independently executed tasks and covers expected loss on this pinned panel, not a broader task population.",
    }


def _write(path: Path, value: object) -> None:
    path.write_text(json.dumps(value, indent=2, sort_keys=True, allow_nan=False) + "\n", encoding="utf-8")


def write_report(run_dir: Path, comparison: Report, rows: Mapping[str, TrialRow], grade: Grade, output: Path) -> None:
    """Write index.json and case details in the caller's private staging directory. Never run or grade a trial."""
    plan = read_plan(run_dir)
    if "eligibility" not in comparison and (eligibility := comparison_gate(run_dir, plan, rows)) is not None:
        comparison = {**comparison, "eligibility": eligibility}
        if eligibility:
            comparison["verdict"] = "no verdict"
    coding = plan["suite"]["name"] == CODING
    catalog = _case_catalog(plan)
    failures: dict[str, list[dict[str, str | int]]] = defaultdict(list)
    for attempt in comparison["attempts"]:
        for key in attempt["failed"]:
            message = attempt.get("failure_reasons", {}).get(key)
            failure: dict[str, str | int] = {"log": f"logs/{attempt['log']}", "cause": _reason(message)}
            if (exit_code := CLOUD_EXIT.match(_inspect_error(message)[1])) and exit_code[1] != "None":
                failure["exit_code"] = int(exit_code[1])
            failures[key].append(failure)
    trials = {
        key: _trial(run_dir, plan, comparison, grade, rows, key, identity, failures[key])
        for key, identity in planned_trials(plan).items()
    }
    (output / "cases").mkdir(exist_ok=True)
    metrics = comparison["metrics"]
    if coding and not any(metric["name"] == "tokens" for metric in metrics):
        metrics = [*metrics, _paired_tokens(plan, trials)]
    metric_groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for metric in metrics:
        name = metric["name"]
        metric_groups[_scope(name, coding)].append({key: value for key, value in metric.items() if key != "per_case"})
    primary = comparison["primary"]
    movement = {
        case: label for label in ("losses", "wins", "ties", "unpaired") for case in (primary[label] if primary else [])
    }
    cases: list[dict[str, Any]] = []
    for case in plan["cases"]:
        case_id = case["id"]
        path = f"cases/{case_id}.json"
        observations = [
            trials[trial_key(case_id, arm, repeat)] for repeat in range(1, plan["repeats"] + 1) for arm in ARMS
        ]
        spreads = {metric["name"]: _spread(metric, case_id) for metric in metrics}
        counts = dict(Counter(trial["status"] for trial in observations))
        change = _object(spreads.get(grade["grader"]["primary"])).get("change")
        row = {
            "case": case_id,
            "movement": movement.get(case_id, "unpaired"),
            "strict_pass_change": change,
            "slots": counts,
            "detail": path,
        }
        if coding and "check" not in _coding_case(case_id):
            row["note"] = "This case has no supplementary check. Its pass is the original grade only."
        if case_id in catalog:
            row["guidance_case_kind"] = catalog[case_id]["kind"]
            row["task_unit"] = catalog[case_id].get("task", case_id)
        cases.append(row)
        _write(
            output / path,
            row
            | {
                "rerun": {
                    "plan": PLAN_FILE,
                    "case": case,
                    "repeats": plan["repeats"],
                    "treatments": "plan.json#/treatments",
                },
                "repeat_spread": spreads,
                "trials": observations,
            },
        )
    order = {"losses": 0, "unpaired": 1, "wins": 2, "ties": 3}
    cases.sort(key=lambda case: (order[case["movement"]], -abs(case["strict_pass_change"] or 0), case["case"]))
    admission = _admission(plan, rows)
    assessment = _assessment(run_dir, plan, comparison, grade, trials, catalog, admission)
    resume = ["evals", "resume", "<run-directory>"]
    if admission:
        resume.extend(["--concurrency", str(admission[0])])
    pins = {
        arm: {
            key: value
            for key, value in _object(plan["treatments"][arm]["identity"]).items()
            if key in CONDITION | {"prompt"}
        }
        for arm in ARMS
    }
    recovered = [key for key, trial in trials.items() if trial["recovered"]]
    _write(
        output / "index.json",
        {
            "version": 1,
            "suite": {"name": plan["suite"]["name"], "version": plan["suite"]["version"]},
            "plan": comparison["plan"],
            "grader": grade["grader"],
            "observations": grade["observations"],
            "paths": {"case_details": "report-directory", "traces_and_plan": "run-directory"},
            "log": f"logs/{log}" if (log := comparison["log"]) else None,
            "assessment": assessment,
            "observed_verdict": comparison["verdict"],
            "primary": comparison["primary"],
            "coverage": {
                key: sorted(value) if isinstance(value, dict) else value
                for key, value in comparison["coverage"].items()
            },
            "metrics": dict(metric_groups),
            "cases": cases,
            "recovered_trials": recovered,
            "serving": {key: value for key, value in comparison.get("serving", {}).items() if key != "trials"} or None,
            "savings": {
                "measured": comparison.get("measured_cost") or measured_cost(planned_trials(plan), rows),
                "all_attempts": comparison["cost"],
                "scope": "Measured trial cost and tokens include descendants when known. Runner seconds do not measure elapsed campaign time. Retained failed-attempt accounting is separate in case details.",
            },
            "rerun": {
                "plan": PLAN_FILE,
                "pins": pins,
                "repeats": plan["repeats"],
                "resume_missing": resume,
                "fresh_pair": "Resolve the exact private plan and prompt pins into a fresh run directory. Do not add new repeats to this comparison.",
            },
        },
    )
