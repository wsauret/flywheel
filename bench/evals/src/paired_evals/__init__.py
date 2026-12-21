"""Paired baseline and candidate evaluations on Inspect AI.

A project describes its evaluation as a suite module: a trusted Python file with a module attribute ``suite`` that
holds a `Suite`. The ``evals`` command plans the trials of that suite for two treatments, runs them as an Inspect AI
task, grades the saved observations, and compares the two sides offline.

The identity of a run is the suite name and version, the id, version, and input hash of every planned case, the
resolved identity and settings of both treatments, and the number of repeats. The identity of a grade is the grader
version and its metric definitions. A resume refuses a run whose identity drifted, and a regrade refuses cases whose
content drifted, so that a saved observation is never reused for an input that it did not measure.
"""

from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from math import isfinite
from pathlib import Path
from typing import Literal, TypeAlias

JSON: TypeAlias = None | bool | int | float | str | list["JSON"] | dict[str, "JSON"]
"""A value that `json.dumps` writes without loss."""

Arm = Literal["baseline", "candidate"]
ARMS: tuple[Arm, Arm] = ("baseline", "candidate")

Goal = Literal["higher", "lower", "descriptive"]

_ID_CHARACTERS = frozenset("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-")


class EvalsError(Exception):
    """A suite or controller refusal the command can show without a traceback."""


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
    """

    data: JSON
    billed_usd: float | None = None
    equivalent_usd: float | None = None
    wall_s: float | None = None

    def __post_init__(self) -> None:
        """Refuse a cost or a duration that is negative or not finite.

        Raises:
            ValueError: A cost or the duration is negative, infinite, or not a number.
        """
        for name in ("billed_usd", "equivalent_usd", "wall_s"):
            value = getattr(self, name)
            if value is not None and (isinstance(value, bool) or not isfinite(value) or value < 0):
                raise ValueError(f"{name} must be a finite non-negative number or None, not {value!r}")


@dataclass(frozen=True)
class Metric:
    """One named number that the grader reports for each trial.

    Attributes:
        name: Metric name.
        goal: ``"higher"`` or ``"lower"`` when a change has a direction, ``"descriptive"`` when it does not.
    """

    name: str
    goal: Goal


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
