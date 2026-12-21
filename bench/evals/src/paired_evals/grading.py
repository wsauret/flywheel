"""Grades the saved observations of a run without running any trial."""

import json
import tempfile
from collections.abc import Sequence
from datetime import UTC, datetime
from math import isfinite
from pathlib import Path
from typing import Literal, NotRequired, TypedDict

from paired_evals import Case, EvalsError, Goal, Grader
from paired_evals.execute import Record, TrialRow, classify_trials, read_trials
from paired_evals.planning import digest, planned_trials, verify_run

GRADES = "grades"


class MetricSpec(TypedDict):
    """One metric definition of a grade."""

    name: str
    goal: Goal
    binary: NotRequired[Literal[True]]


class GraderSpec(TypedDict):
    """The identity of a grader."""

    version: str
    metrics: list[MetricSpec]
    primary: str


class TrialGrade(TypedDict):
    """The grade of one trial: its metric values, or the error that left it ungraded."""

    metrics: NotRequired[dict[str, float | None]]
    error: NotRequired[str]


class Grade(TypedDict):
    """One grade file."""

    grader: GraderSpec
    log: str
    observations: str
    graded_at: str
    trials: dict[str, TrialGrade]


def grader_spec(grader: Grader) -> GraderSpec:
    """Returns the identity of a grader: its version and its metric definitions."""
    metrics: list[MetricSpec] = []
    for metric in grader.metrics:
        spec: MetricSpec = {"name": metric.name, "goal": metric.goal}
        if metric.binary:
            spec["binary"] = True
        metrics.append(spec)
    return {
        "version": grader.version,
        "metrics": metrics,
        "primary": grader.primary,
    }


def observations_digest(rows: Sequence[TrialRow]) -> str:
    """Returns the identity of the successful trials of a log, in a form that does not depend on their order."""
    return digest(sorted([row.key, row.identity, row.record] for row in rows if row.record is not None))


def _grade_one(grader: Grader, case: Case, record: Record, run_dir: Path) -> TrialGrade:
    try:
        values = dict(grader.grade(case, record["observation"], run_dir / record["artifacts"]))
    except Exception as error:
        return {"error": f"{type(error).__name__}: {error}"}
    names = [metric.name for metric in grader.metrics]
    if sorted(values) != sorted(names):
        return {"error": f"the grader returned metrics {sorted(values)}, not {sorted(names)}"}
    for metric in grader.metrics:
        name, value = metric.name, values[metric.name]
        if value is not None and (isinstance(value, bool) or not isinstance(value, int | float) or not isfinite(value)):
            return {"error": f"metric {name} is {value!r}, not a finite number or None"}
        if metric.binary and value not in (None, 0, 1):
            return {"error": f"metric {name} is {value!r}, not zero, one or None"}
    return {"metrics": values}


def grade_run(run_dir: Path) -> tuple[Path, bool]:
    """Grades the successful trials of the newest log with the suite's current grader.

    Each grader and set of observations gets its own grade file, so an earlier grade is never overwritten. A
    regrade with a changed grader writes a new file next to the earlier one.

    Args:
        run_dir: The run directory.

    Returns:
        The grade file, and whether this call wrote it. An existing file for the same grader and observations is
        returned unchanged.

    Raises:
        EvalsError: The run has no log yet, or a planned case changed since the run was planned.
    """
    plan, suite = verify_run(run_dir, cases_only=True)
    log, rows = read_trials(run_dir)
    if log is None:
        raise EvalsError(f"{run_dir} has no trials to grade yet")
    spec = grader_spec(suite.grader)
    clean = list(classify_trials(rows, planned_trials(plan)).clean.values())
    observed = observations_digest(clean)
    folder = run_dir / GRADES
    cases = {case.id: case for case in suite.cases}
    trials = {
        row.key: _grade_one(suite.grader, cases[row.key.split(":")[0]], row.record, run_dir)
        for row in clean
        if row.record is not None
    }
    # Recheck external evidence even when the version is unchanged. A repaired grader can replace a failed
    # attempt without erasing it, and repeated identical grades need no additional file.
    prefix = f"{digest(spec)[:12]}-{observed[:12]}"
    previous = max(((read_grade(path)["graded_at"], path) for path in folder.glob(f"{prefix}-*.json")), default=None)
    if previous is not None and read_grade(previous[1])["trials"] == trials:
        return previous[1], False
    grade: Grade = {
        "grader": spec,
        "log": log,
        "observations": observed,
        "graded_at": datetime.now(UTC).isoformat(timespec="microseconds"),
        "trials": trials,
    }
    folder.mkdir(mode=0o700, exist_ok=True)
    path = folder / f"{prefix}-{digest(grade)[:12]}.json"
    # Interrupted writes must never appear in the set of reusable grades.
    with tempfile.TemporaryDirectory(dir=folder) as staging:
        staged = Path(staging) / path.name
        staged.write_text(json.dumps(grade, indent=2, sort_keys=True))
        staged.replace(path)
    return path, True


def read_grade(path: Path) -> Grade:
    """Read a complete grade or report which saved file is unusable."""
    try:
        return json.loads(path.read_text())
    except json.JSONDecodeError as error:
        raise EvalsError(f"invalid grade file {path}") from error


def find_grade(run_dir: Path, rows: Sequence[TrialRow], version: str | None, exact: Path | None) -> Grade | None:
    """Returns the newest grade of the newest log's observations, optionally by one grader version, or None."""
    observed = observations_digest(rows)
    if exact is not None:
        grade = read_grade(exact)
        if grade["observations"] != observed:
            raise EvalsError("observations changed during grading")
        return grade
    grades = [read_grade(path) for path in (run_dir / GRADES).glob(f"*-{observed[:12]}*.json")]
    current = [grade for grade in grades if grade["observations"] == observed]
    matching = [grade for grade in current if version in (None, grade["grader"]["version"])]
    if version is not None and not matching:
        available = sorted({grade["grader"]["version"] for grade in current})
        raise EvalsError(
            f"unknown grader {version!r} for these observations; available: {', '.join(available) or 'none'}"
        )
    return max(matching, key=lambda grade: grade["graded_at"], default=None)
