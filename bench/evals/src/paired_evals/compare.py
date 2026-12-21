"""Compares the two sides of a run from its saved trials and grade, without running or grading anything."""

from collections.abc import Callable
from pathlib import Path
from statistics import fmean
from typing import Literal, NotRequired, TypedDict

from paired_evals import ARMS, Arm, Goal
from paired_evals.execute import Attempt, Record, classify_trials, history, read_trials
from paired_evals.grading import GraderSpec, find_grade
from paired_evals.planning import SuiteEntry, TreatmentEntry, plan_id, planned_trials, read_plan, trial_key

MeasureName = Literal["billed_usd", "equivalent_usd", "wall_s", "runner_s"]
MEASURES: tuple[MeasureName, ...] = ("billed_usd", "equivalent_usd", "wall_s", "runner_s")
Verdict = Literal["improved", "regressed", "unchanged", "no verdict"]


class Coverage(TypedDict):
    """Which planned trials have a usable result, and why the others do not."""

    planned: int
    measured: int
    missing: list[str]
    failed: dict[str, str | None]
    duplicated: list[str]
    drifted: list[str]
    unplanned: list[str]
    ungraded: dict[str, str]


class MetricSummary(TypedDict):
    """Both sides of one metric over the cases that have every repeat on both sides."""

    name: str
    goal: Goal
    baseline: float | None
    candidate: float | None
    change: float | None
    paired_cases: int
    cases: int
    unknown_values: dict[Arm, int]
    per_case: dict[str, dict[Arm, list[float | None]]]


class Primary(TypedDict):
    """Per-case outcomes of the primary metric; ``gain`` is the change in the metric's good direction."""

    name: str
    goal: Goal
    gain: float | None
    wins: list[str]
    losses: list[str]
    ties: list[str]
    unpaired: list[str]


class Total(TypedDict):
    """The total of one measure on one side, or None when any planned trial lacks it."""

    total: float | None
    subtotal: NotRequired[float]
    known: int
    of: int


class Measure(TypedDict):
    """One measure with the full change and the change across only pairs with two known values."""

    baseline: Total
    candidate: Total
    change: float | None
    paired_change: float | None
    pairs: int


class Report(TypedDict):
    """The comparison of a run."""

    run: str
    plan: str
    suite: SuiteEntry
    treatments: dict[Arm, TreatmentEntry]
    repeats: int
    log: str | None
    attempts: list[Attempt]
    grader: GraderSpec | None
    coverage: Coverage
    metrics: list[MetricSummary]
    primary: Primary | None
    cost: dict[MeasureName, Measure]
    measured_cost: NotRequired[dict[MeasureName, Measure]]
    verdict: Verdict
    reasons: list[str]


def _mean(values: list[float | None]) -> float | None:
    """Returns the mean, or None when any value is unknown."""
    known = [value for value in values if value is not None]
    return fmean(known) if known and len(known) == len(values) else None


def _total(values: list[float | None]) -> Total:
    known = [value for value in values if value is not None]
    result: Total = {"total": sum(known) if len(known) == len(values) else None, "known": len(known), "of": len(values)}
    if known and result["total"] is None:
        result["subtotal"] = sum(known)
    return result


def _summarize(
    name: str,
    goal: Goal,
    case_ids: list[str],
    per_case: dict[str, dict[Arm, list[float | None]]],
    *,
    binary: bool = False,
) -> tuple[MetricSummary, dict[str, float]]:
    """Summarizes one metric and returns the per-case change of every case that both sides cover."""
    paired: dict[str, tuple[float, float]] = {}
    for case in case_ids:
        baseline, candidate = _mean(per_case[case]["baseline"]), _mean(per_case[case]["candidate"])
        if baseline is not None and candidate is not None:
            paired[case] = (baseline, candidate)
    baseline = fmean(pair[0] for pair in paired.values()) if paired else None
    candidate = fmean(pair[1] for pair in paired.values()) if paired else None
    change = candidate - baseline if candidate is not None and baseline is not None else None
    changes = {case: pair[1] - pair[0] for case, pair in paired.items()}
    if binary and paired:
        # Every case has the same planned repeat count and only complete pairs enter this calculation.
        repeats = len(per_case[next(iter(paired))]["baseline"])
        counts = {case: [per_case[case][arm].count(1) for arm in ARMS] for case in paired}
        total = repeats * len(counts)
        baseline = sum(a for a, _ in counts.values()) / total
        candidate = sum(b for _, b in counts.values()) / total
        change = sum(b - a for a, b in counts.values()) / total
        changes = {case: (b - a) / repeats for case, (a, b) in counts.items()}
    summary: MetricSummary = {
        "name": name,
        "goal": goal,
        "baseline": baseline,
        "candidate": candidate,
        "change": change,
        "paired_cases": len(paired),
        "cases": len(case_ids),
        "unknown_values": {arm: sum(values[arm].count(None) for values in per_case.values()) for arm in ARMS},
        "per_case": per_case,
    }
    return summary, changes


def _cost(planned: dict[str, str], amount: Callable[[str, MeasureName], float | None]) -> dict[MeasureName, Measure]:
    totals: dict[MeasureName, Measure] = {}
    for measure in MEASURES:
        amounts = {arm: [amount(key, measure) for key in planned if f":{arm}:" in key] for arm in ARMS}
        pairs = [
            (a, b)
            for a, b in zip(amounts["baseline"], amounts["candidate"], strict=True)
            if a is not None and b is not None
        ]
        delta = sum(b for _, b in pairs) - sum(a for a, _ in pairs) if pairs else None
        totals[measure] = {
            "baseline": _total(amounts["baseline"]),
            "candidate": _total(amounts["candidate"]),
            "change": delta if len(pairs) == len(amounts["baseline"]) else None,
            "paired_change": delta,
            "pairs": len(pairs),
        }
    return totals


def compare_run(run_dir: Path, grader_version: str | None = None, *, exact_grade: Path | None = None) -> Report:
    """Compares the candidate with the baseline on every planned case.

    A case counts for a metric only when every repeat of both arms has a value. A verdict needs complete
    coverage: every planned trial ran once with the planned identity, succeeded, and has a grade with a value of
    the primary metric. Otherwise the verdict is ``"no verdict"`` and ``reasons`` says what is missing.

    Args:
        run_dir: The run directory.
        grader_version: Compare the grade of this grader version instead of the newest grade.
        exact_grade: Select the exact grade just produced by a run or resume.

    Returns:
        The report, which `json.dumps` writes as is.
    """
    plan = read_plan(run_dir)
    planned = planned_trials(plan)
    log, rows = read_trials(run_dir)
    slots = classify_trials(rows, planned)
    clean = slots.clean
    grade = find_grade(run_dir, list(clean.values()), grader_version, exact_grade) if log else None
    grades = grade["trials"] if grade else {}
    records: dict[str, Record] = {key: row.record for key, row in clean.items() if row.record is not None}
    values = {key: grades[key]["metrics"] for key in records if "metrics" in grades.get(key, {})}
    coverage: Coverage = {
        "planned": len(planned),
        "measured": len(records),
        "missing": slots.missing,
        "failed": {key: row.error for key, row in clean.items() if row.record is None},
        "duplicated": slots.duplicated,
        "drifted": slots.drifted,
        "unplanned": slots.unplanned,
        "ungraded": {key: grades.get(key, {}).get("error", "no grade") for key in records if key not in values},
    }

    case_ids = [case["id"] for case in plan["cases"]]
    repeats = range(1, plan["repeats"] + 1)
    spec = grade["grader"] if grade else None
    metrics: list[MetricSummary] = []
    primary: Primary | None = None
    for metric in spec["metrics"] if spec else []:
        name = metric["name"]
        per_case: dict[str, dict[Arm, list[float | None]]] = {
            case: {arm: [values.get(trial_key(case, arm, repeat), {}).get(name) for repeat in repeats] for arm in ARMS}
            for case in case_ids
        }
        summary, changes = _summarize(name, metric["goal"], case_ids, per_case, binary=metric.get("binary", False))
        metrics.append(summary)
        if spec and name == spec["primary"]:
            sign = 1 if metric["goal"] == "higher" else -1
            gains = {case: sign * change for case, change in changes.items()}
            primary = {
                "name": name,
                "goal": metric["goal"],
                "gain": sign * summary["change"] if summary["change"] is not None else None,
                "wins": [case for case, gain in gains.items() if gain > 0],
                "losses": [case for case, gain in gains.items() if gain < 0],
                "ties": [case for case, gain in gains.items() if gain == 0],
                "unpaired": [case for case in case_ids if case not in gains],
            }

    def measured(key: str, measure: MeasureName) -> float | None:
        return records[key][measure] if key in records else None

    def all_attempts(key: str, measure: MeasureName) -> float | None:
        # The final observation cannot price or time earlier failures. Only the solver times its own retries.
        if key in clean and (clean[key].resumed or (clean[key].retried and measure != "runner_s")):
            return None
        return measured(key, measure)

    gaps = (
        ("missing results", coverage["missing"]),
        ("trials not measured", coverage["failed"]),
        ("duplicate trials", coverage["duplicated"]),
        ("changed trial identities", coverage["drifted"]),
        ("unplanned trials", coverage["unplanned"]),
        ("measured trials without grades", coverage["ungraded"]),
    )
    reasons = [f"{label}: {len(found)}" for label, found in gaps if found]
    if log and grade is None:
        reasons.append("no grade matches the current observations; run `evals grade`")
    if primary and primary["unpaired"]:
        count = len(primary["unpaired"])
        reasons.append(f"the primary metric is unknown for {count} {'case' if count == 1 else 'cases'}")
    verdict: Verdict = "no verdict"
    if not reasons and primary and primary["gain"] is not None:
        verdict = "improved" if primary["gain"] > 0 else "regressed" if primary["gain"] < 0 else "unchanged"
    report: Report = {
        "run": str(run_dir),
        "plan": plan_id(plan),
        "suite": plan["suite"],
        "treatments": plan["treatments"],
        "repeats": plan["repeats"],
        "log": log,
        "attempts": history(run_dir),
        "grader": spec,
        "coverage": coverage,
        "metrics": metrics,
        "primary": primary,
        "cost": _cost(planned, all_attempts),
        "verdict": verdict,
        "reasons": reasons,
    }
    if plan["suite"].get("separate_measured_cost"):
        report["measured_cost"] = _cost(planned, measured)
    return report
