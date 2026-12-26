"""Paired baseline and candidate evaluations on Inspect AI.

A project describes its evaluation as a suite module: a trusted Python file with a module attribute ``suite`` that
holds a `Suite`. The ``evals`` command plans the trials of that suite for two treatments, runs them as an Inspect AI
task, grades the saved observations, and compares the two sides offline.

The identity of a run is the suite name and version, the id, version, and input hash of every planned case, the
resolved identity and settings of both treatments, and the number of repeats. The identity of a grade is the grader
version and its metric definitions. A resume refuses a run whose identity drifted, and a regrade refuses cases whose
content drifted, so that a saved observation is never reused for an input that it did not measure.
"""

import re
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from math import isfinite
from pathlib import Path
from typing import TYPE_CHECKING, Literal, TypeAlias

if TYPE_CHECKING:
    from paired_evals.compare import Report
    from paired_evals.execute import TrialRow
    from paired_evals.grading import Grade
    from paired_evals.planning import Plan

JSON: TypeAlias = None | bool | int | float | str | list["JSON"] | dict[str, "JSON"]
"""A value that `json.dumps` writes without loss."""

Arm = Literal["baseline", "candidate"]
ARMS: tuple[Arm, Arm] = ("baseline", "candidate")

Goal = Literal["higher", "lower", "descriptive"]

ReportCallback: TypeAlias = Callable[[Path, "Report", Mapping[str, "TrialRow"], "Grade", Path], None]
"""Write a suite's private, versioned agent report for the exact saved grade."""

ComparisonGate: TypeAlias = Callable[[Path, "Plan", Mapping[str, "TrialRow"]], Mapping[str, str] | None]
"""Return bounded eligibility reasons keyed by code, or None if the suite's gate does not apply."""

_ID_CHARACTERS = frozenset("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-")


class EvalsError(Exception):
    """A suite or controller refusal the command can show without a traceback."""


class TrialFailure(EvalsError):  # noqa: N818 - bounded producer failure signal
    """Report why an attempt was not measured, without forwarding diagnostics."""

    def __init__(self, kind: str, message: str) -> None:
        """Bind the producer's non-secret failure kind to a human-readable message."""
        if not re.fullmatch(r"[a-z][a-z0-9_]{0,47}", kind):
            raise ValueError("invalid trial failure kind")
        self.kind = kind
        super().__init__(message)

    def __repr__(self) -> str:
        """Expose only the kind in the retained Inspect error envelope."""
        return f"TrialFailure({self.kind!r})"


class Throttled(EvalsError):  # noqa: N818 - public signal for an unmeasured trial
    """The provider refused this trial. Never raise this for a measured product outcome."""

    def __init__(self, retry_after_s: float | None, *, quota: bool = False) -> None:
        """Supply the provider's minimum delay, if known. Set quota only for an exhausted usage window.

        Raises:
            ValueError: The delay is not finite and non-negative, or quota is not a boolean.
        """
        if retry_after_s is not None and (
            not isinstance(retry_after_s, int | float)
            or isinstance(retry_after_s, bool)
            or not isfinite(retry_after_s)
            or retry_after_s < 0
        ):
            raise ValueError("retry_after_s must be a finite non-negative number or None")
        if not isinstance(quota, bool):
            raise ValueError("quota must be a boolean")
        self.retry_after_s = retry_after_s
        self.quota = quota
        super().__init__("provider quota exhausted" if quota else f"provider throttled (retry_after_s={retry_after_s})")

    def refusal(self) -> dict[str, object]:
        """Return only the non-secret signal for the controller and the attempt log."""
        return {"kind": "quota" if self.quota else "throttled", "retry_after_s": self.retry_after_s}


@dataclass(frozen=True)
class Case:
    """One evaluation case.

    Attributes:
        id: Stable identifier of letters, digits, ``.``, ``_`` and ``-``. It names the artifact directories.
        version: Content version that the project supplies. Change it when anything that the case depends on
            outside ``input`` changes, such as a fixture file.
        input: Data that the runner and the grader receive. Its hash is part of the run identity.
    """

    id: str
    version: str
    input: JSON = None

    def __post_init__(self) -> None:
        """Refuse an id that cannot name a directory.

        Raises:
            ValueError: The id is empty, starts with a dot, or holds another character.
        """
        if not self.id or self.id.startswith(".") or not set(self.id) <= _ID_CHARACTERS:
            raise ValueError(f"case id {self.id!r} must use only letters, digits, '.', '_' and '-'")


@dataclass(frozen=True)
class Treatment:
    """One side of the comparison, as the suite resolved it.

    Attributes:
        ref: The reference that the person gave, such as a branch or a commit.
        settings: Suite-specific options, such as a model or an effort level.
        identity: What `Suite.resolve` returned for ``ref`` and ``settings``. Equal identities and settings mean
            the same treatment.
    """

    ref: str
    settings: Mapping[str, str]
    identity: JSON


@dataclass(frozen=True)
class Trial:
    """One planned run of one case on one side.

    Attributes:
        case: The case to measure.
        arm: ``"baseline"`` or ``"candidate"``.
        treatment: The treatment of that arm.
        repeat: Repeat number, starting at 1.
        artifacts: A new empty private directory for this attempt. Earlier attempts keep their own directories.
    """

    case: Case
    arm: Arm
    treatment: Treatment
    repeat: int
    artifacts: Path


@dataclass(frozen=True)
class Observation:
    """What one trial measured, saved before any grading.

    Attributes:
        data: Everything that the grader needs besides the case and the artifact directory.
        billed_usd: Money that the trial was charged, or None when unknown.
        equivalent_usd: The price of the same usage at list rates, or None when unknown.
        wall_s: Seconds that the measured work took by the suite's own clock, such as a replayed earlier
            execution, or None. The runner's own duration is recorded separately in any case.
        requests_by_provider: How many requests each provider served, or None when unknown.
    """

    data: JSON
    billed_usd: float | None = None
    equivalent_usd: float | None = None
    wall_s: float | None = None
    requests_by_provider: Mapping[str, int] | None = None

    def __post_init__(self) -> None:
        """Refuse a cost or a duration that is negative or not finite, and a request count that is not positive.

        Raises:
            ValueError: A cost or the duration is negative, infinite, or not a number, or a request count is invalid.
        """
        for name in ("billed_usd", "equivalent_usd", "wall_s"):
            value = getattr(self, name)
            if value is not None and (isinstance(value, bool) or not isfinite(value) or value < 0):
                raise ValueError(f"{name} must be a finite non-negative number or None, not {value!r}")
        counts = self.requests_by_provider
        if counts is not None and not (
            isinstance(counts, Mapping) and all(type(count) is int and count > 0 for count in counts.values())
        ):
            raise ValueError("requests_by_provider must map each provider to a positive count, or be None")


@dataclass(frozen=True)
class Metric:
    """One named number that the grader reports for each trial.

    Attributes:
        name: Metric name.
        goal: ``"higher"`` or ``"lower"`` when a change has a direction, ``"descriptive"`` when it does not.
        binary: The only measured values are zero and one. Compare exact pass counts before division.
    """

    name: str
    goal: Goal
    binary: bool = False


@dataclass(frozen=True)
class Grader:
    """Turns a saved observation into metric values.

    Attributes:
        version: Grader version. Change it when the grade of any observation can change; a new version grades
            the same observations again into a new grade file.
        metrics: The metrics that every grade reports.
        primary: Name of the directed metric that decides the verdict.
        grade: Called as ``grade(case, observation_data, artifacts)``. It returns a value for every metric, with
            None for a value that it could not measure. A raised exception records the trial as ungraded.
    """

    version: str
    metrics: Sequence[Metric]
    primary: str
    grade: Callable[[Case, JSON, Path], Mapping[str, float | None]]

    def __post_init__(self) -> None:
        """Refuse duplicate metrics and a primary metric that cannot decide a verdict.

        Raises:
            ValueError: Metric names repeat, or the primary metric is unknown or descriptive.
        """
        names = [metric.name for metric in self.metrics]
        if len(set(names)) != len(names):
            raise ValueError(f"metric names repeat: {names}")
        goals = {metric.name: metric.goal for metric in self.metrics}
        if goals.get(self.primary, "descriptive") == "descriptive":
            raise ValueError(f"primary metric {self.primary!r} must be a metric with goal 'higher' or 'lower'")


def immutable_reference(ref: str, _settings: Mapping[str, str]) -> JSON:
    """Use a literal treatment value, never a moving branch or tag, as its own identity."""
    return ref


@dataclass(frozen=True)
class Suite:
    """A project's evaluation: its cases, its trial runner, and its grader.

    Attributes:
        name: Suite name.
        version: Version of the runner and its configuration. Change it when a trial of the same case and
            treatment can produce a different observation.
        cases: Every case of the suite. A run can select a subset.
        run: Runs one trial and returns its observation. Report a product failure as an observation that the
            grader scores; raise only when the trial could not be measured, which records an infrastructure gap
            that a resume runs again.
        grader: Grades saved observations without running a trial.
        resolve: Return a stable execution identity, such as the commit that a branch names. Execute the
            pinned identity, not the moving ref. For literal variants use ``immutable_reference``.
            Raise to reject an invalid reference or setting before any trial starts.
        local_only: The trials need this machine and cannot run on a remote worker.
        max_concurrency: The most trials that may run at once, such as 1 for a serial suite, or None.
        prepare: Optional setup for a local suite that owns a batch. Called once before a run with pending
            trials, including on resume. Reuse settled work in the run directory. Never called when planning,
            comparing or grading. Raise on failure to prevent dispatch.
        capacity_key: Group treatments sharing a provider limit by a non-secret key. Defaults to one group.
            Raise `Throttled` from ``run`` only for a provider refusal that can safely start a new attempt.
        resolve_worker: Opt in to sending the non-secret pinned identity to the worker. Verify it against the
            image and return the resolved identity for comparison. Otherwise the worker calls ``resolve``.
        validate_plan: Check both resolved treatments and the cloud flag on run and resume, including dry runs.
            Raise to refuse the plan. Do not prepare resources or access credentials here.
        setup: Prepare the controller once before pending work on run or resume. Receives the run directory,
            selected cases, both planned treatments, repeats, cloud flag, and the arms with pending trials.
            Never called when no trial needs to launch. Raise to prevent dispatch.
        balance_pair_order: Alternate the first arm across cases and repeats in the trial schedule.
        interpretation: Optional context for interpreting the saved comparison.
        separate_measured_cost: Report known observation amounts separately from all-attempt totals.
        cloud_auth: Export an access-only snapshot for a new cloud attempt, using the planned trial identity.
            Called only with SSM auth enabled. The suite validates the selection before returning the bytes.
        report: Optional agent report callback. Receives ``(run_dir, comparison, rows, grade, output)`` after
            an executed run, executed resume, or grade, including partial results. ``rows`` includes only
            unique slots with the planned identity, including unmeasured rows. Treat the inputs as read-only.
            Write a versioned ``index.json`` object and any relative JSON or JSONL details inside the empty
            staging directory ``output``. Select safe fields rather than copying inputs: observations and error
            text (including ``comparison["attempts"][i]["failure_reasons"]``) can hold private content.
            The controller publishes the complete directory and prints the index path. Callback failure does
            not change the saved grade or verdict.
        needs_admission: Opt a treatment into durable controller admission evidence.
        observation_gap: Return a bounded reason for retrying an observation while retaining its evidence.
        comparison_gate: Check clean saved records for additional comparison requirements. Save the result
            with the grade so read-only compare never needs to import the suite named by a run.
        historical_cases: Exact previously planned case inputs the current grader can still read. Only
            regrading accepts them; choosing case inputs for new runs and resuming always use current cases.
        case_workers: Every case has its own worker image. A cloud plan must name the task definition of each
            planned case in ``case_task_definitions``, or it is refused before any trial starts.
    """

    name: str
    version: str
    cases: Sequence[Case]
    run: Callable[[Trial], Awaitable[Observation]]
    grader: Grader
    resolve: Callable[[str, Mapping[str, str]], JSON]
    local_only: bool = False
    max_concurrency: int | None = None
    prepare: Callable[[Path, Sequence[Case], Mapping[Arm, Treatment], int], None] | None = None
    capacity_key: Callable[[Treatment], str] | None = None
    resolve_worker: Callable[[str, Mapping[str, str], JSON], JSON] | None = None
    validate_plan: Callable[[Mapping[Arm, Treatment], bool], None] | None = None
    setup: Callable[[Path, Sequence[Case], Mapping[Arm, Treatment], int, bool, frozenset[Arm]], None] | None = None
    balance_pair_order: bool = False
    interpretation: str | None = None
    separate_measured_cost: bool = False
    cloud_auth: Callable[[Trial], bytes] | None = None
    report: ReportCallback | None = None
    needs_admission: Callable[[Treatment], bool] | None = None
    observation_gap: Callable[[Observation], str | None] | None = None
    comparison_gate: ComparisonGate | None = None
    historical_cases: Sequence[Case] = ()
    case_workers: bool = False

    def __post_init__(self) -> None:
        """Refuse repeated case ids and a concurrency cap below one.

        Raises:
            ValueError: Two cases share an id, or ``max_concurrency`` is below 1.
        """
        ids = [case.id for case in self.cases]
        if len(set(ids)) != len(ids):
            raise ValueError(f"suite {self.name!r} repeats case ids")
        if self.max_concurrency is not None and self.max_concurrency < 1:
            raise ValueError("max_concurrency must be at least 1")
        if self.prepare is not None and not self.local_only:
            raise ValueError("batch preparation requires a local-only suite")
