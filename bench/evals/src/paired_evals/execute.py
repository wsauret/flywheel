"""Runs planned trials as an Inspect AI task and reconciles its logs with local completions.

Inspect owns scheduling, repeats (epochs), logs, and selective retry. A retry recreates the task through
`paired_trials`, which checks the run identity first, because Inspect itself reuses a saved sample by its id
even when the sample's input changed.
"""

import hashlib
import json
import sys
import time
from collections import defaultdict
from collections.abc import Mapping, Sequence
from contextvars import ContextVar
from dataclasses import dataclass, replace
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Generic, NotRequired, TypedDict, TypeVar
from uuid import uuid4

import inspect_ai
from inspect_ai import Task, task
from inspect_ai.dataset import Sample
from inspect_ai.log import list_eval_logs, read_eval_log, read_eval_log_sample_summaries
from inspect_ai.solver import Generate, Solver, TaskState, solver
from inspect_ai.util import store

from paired_evals import (
    ARMS,
    JSON,
    Arm,
    Case,
    EvalsError,
    Observation,
    Suite,
    Throttled,
    Treatment,
    Trial,
    TrialFailure,
)
from paired_evals.fargate import CloudConfig
from paired_evals.planning import (
    PLAN_FILE,
    Plan,
    case_identity,
    digest,
    load_suite,
    planned_trials,
    read_plan,
    treatment,
    trial_identity,
    trial_key,
    verify_run,
)
from paired_evals.recovery import TrialAdmission
from paired_evals.remote import RemoteRunner

RECORD = "paired_evals.record"
REFUSALS = "paired_evals.refusals"
LOGS = "logs"
TRIALS = "trials"
_COMPLETIONS = "completions"


class Record(TypedDict):
    """The observation, accounting, and evidence of a measured trial."""

    observation: JSON
    billed_usd: float | None
    equivalent_usd: float | None
    wall_s: float | None
    runner_s: float
    artifacts: str
    artifact_digest: str
    requests_by_provider: NotRequired[dict[str, int]]
    unsettled: NotRequired[str]
    admission: NotRequired[dict[str, JSON]]
    remote_attempt: NotRequired[int]


class _Completion(TypedDict):
    request_sha256: str
    record: Record
    refusals: list[dict[str, object]]


@dataclass(frozen=True)
class _Result:
    key: str
    identity: str
    record: Record | None
    refusals: list[dict[str, object]]
    error: str | None = None


@dataclass(frozen=True)
class _Invocation:
    suite: Suite
    concurrency: int
    pending_arms: frozenset[Arm]
    settled: dict[str, _Result]
    id: str


# Inspect logs task arguments and replays them on resume. Keep the prepared suite in memory only.
_INVOCATION: ContextVar[_Invocation | None] = ContextVar("paired_evals.invocation", default=None)


def _completion_path(root: Path, key: str) -> Path:
    case, arm, repeat = key.split(":")
    return root / _COMPLETIONS / case / arm / f"{repeat}.json"


def _save_completion(root: Path, key: str, identity: str, record: Record, refusals: list[dict[str, object]]) -> None:
    # This file is outside the runner's artifact directory and exists only after a validated return.
    completion: _Completion = {"request_sha256": digest([key, identity]), "record": record, "refusals": refusals}
    path = _completion_path(root, key)
    _write_atomic(path, {"sha256": digest(completion), "completion": completion})


def _write_atomic(path: Path, data: object) -> None:
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with TemporaryDirectory(dir=path.parent) as staging:
        staged = Path(staging) / path.name
        staged.write_text(json.dumps(data))
        staged.replace(path)


def _read_completion(root: Path, key: str, identity: str) -> _Result | None:
    try:
        envelope = json.loads(_completion_path(root, key).read_bytes())
        completion: _Completion = envelope["completion"]
        if envelope["sha256"] != digest(completion) or completion["request_sha256"] != digest([key, identity]):
            raise ValueError("completion or request digest mismatch")
        return _Result(key, identity, completion["record"], completion["refusals"])
    except FileNotFoundError:
        return None
    except (KeyError, TypeError, ValueError, OSError) as error:
        raise EvalsError(f"saved completion changed for {key}; refusing to reuse the trial") from error


def artifact_digest(folder: Path) -> str:
    """Bind the files a grader can read to the observation, independently of file timestamps."""
    if not folder.is_dir() or folder.is_symlink():
        raise EvalsError(f"missing or unsafe artifact directory: {folder}")
    entries = {}
    for path in sorted(folder.rglob("*")):
        if path.is_symlink() or not (path.is_file() or path.is_dir()):
            raise EvalsError(f"unsupported artifact: {path}")
        if path.is_file():
            with path.open("rb") as stream:
                entries[path.relative_to(folder).as_posix()] = hashlib.file_digest(stream, "sha256").hexdigest()
    return hashlib.sha256(json.dumps(entries, sort_keys=True).encode()).hexdigest()


def _attempt_name(number: int) -> str:
    return f"attempt-{number}"


def _admission_record(directory: Path, attempt: int, invocation: _Invocation, capacity: str | None) -> dict[str, JSON]:
    # Save before dispatch, outside the worker's writable artifacts. A resumed remote call may recover a
    # subject started by any earlier dispatch for this slot, so all possible policies must be known.
    current = {"cap": invocation.concurrency, "invocation": invocation.id, "capacity_key_sha256": digest(capacity)}
    _write_atomic(directory / f"{attempt}.json", current)
    prior: list[JSON] = []
    for number in range(1, attempt):
        try:
            prior.append(json.loads((directory / f"{number}.json").read_bytes()))
        except (ValueError, OSError):
            prior.append(None)
    return {"version": 1, **current, "prior": prior}


async def run_trial(suite: Suite, treatment: Treatment, case: Case, arm: Arm, repeat: int, run_dir: Path) -> Record:
    """Runs one trial in a new artifact directory and saves its completion when it has a local plan.

    Args:
        suite: The suite whose runner measures the trial.
        treatment: The treatment of ``arm``.
        case: The case to measure.
        arm: The side of the comparison.
        repeat: Repeat number, starting at 1.
        run_dir: The run directory that holds the artifact directories.

    Returns:
        The record that a grade reads: ``observation``, ``billed_usd``, ``equivalent_usd``, ``wall_s`` from the
        observation, ``runner_s`` that this call measured, ``artifacts``, the attempt's directory relative to
        ``run_dir``, and ``requests_by_provider`` when the observation has it.

    Raises:
        Exception: What the runner raised, or TypeError when it returned no JSON-serializable `Observation`.
        EvalsError: The request does not match the local plan.
    """
    identity = None
    if (run_dir / PLAN_FILE).is_file():
        plan = read_plan(run_dir)
        if "cloud" not in plan:
            entry = case_identity(case)
            requested = {"ref": treatment.ref, "settings": dict(treatment.settings), "identity": treatment.identity}
            if (
                suite.name != plan["suite"]["name"]
                or suite.version != plan["suite"]["version"]
                or entry not in plan["cases"]
                or not 1 <= repeat <= plan["repeats"]
                or digest(requested) != digest(plan["treatments"][arm])
            ):
                raise EvalsError(f"trial {trial_key(case.id, arm, repeat)} does not match the local plan")
            identity = trial_identity(plan, entry, arm)
    return await _measure_trial(suite, treatment, case, arm, repeat, run_dir, identity=identity)


async def _measure_trial(
    suite: Suite,
    treatment: Treatment,
    case: Case,
    arm: Arm,
    repeat: int,
    run_dir: Path,
    *,
    identity: str | None,
    started_retries: float | None = None,
    refusals: list[dict[str, object]] | None = None,
    invocation: _Invocation | None = None,
    capacity: str | None = None,
) -> Record:
    key = trial_key(case.id, arm, repeat)
    attempts = run_dir / TRIALS / case.id / arm / str(repeat)
    attempts.mkdir(mode=0o700, parents=True, exist_ok=True)
    number = sum(1 for _ in attempts.iterdir()) + 1
    artifacts = attempts / _attempt_name(number)
    artifacts.mkdir(mode=0o700)
    started = time.perf_counter()
    admission_dir = run_dir / "admission" / case.id / arm / str(repeat)
    policy = (
        _admission_record(admission_dir, number, invocation, capacity)
        if invocation and suite.needs_admission and suite.needs_admission(treatment)
        else None
    )
    try:
        trial = Trial(case=case, arm=arm, treatment=treatment, repeat=repeat, artifacts=artifacts)
        runner = suite.run
        remote_attempt = None
        floor_path = admission_dir / "rejected-remote-attempt.json"
        if isinstance(runner, RemoteRunner):
            try:
                floor = json.loads(floor_path.read_bytes())
            except FileNotFoundError:
                floor = 0
            if type(floor) is not int or floor < 0:
                raise EvalsError(f"invalid saved remote attempt for {key}")
            observation, remote_attempt = await runner.measure(trial, after_attempt=floor)
        else:
            observation = await runner(trial)
        if not isinstance(observation, Observation):
            raise TypeError(f"the runner returned {type(observation).__name__}, not Observation")
        data = json.loads(json.dumps(observation.data, allow_nan=False))
        record: Record = {
            "observation": data,
            "billed_usd": observation.billed_usd,
            "equivalent_usd": observation.equivalent_usd,
            "wall_s": observation.wall_s,
            "runner_s": time.perf_counter() - started,
            "artifacts": str(artifacts.relative_to(run_dir)),
            "artifact_digest": artifact_digest(artifacts),
        }
        if observation.requests_by_provider is not None:
            record["requests_by_provider"] = dict(observation.requests_by_provider)
        if policy is not None:
            record["admission"] = policy
        if remote_attempt is not None:
            record["remote_attempt"] = remote_attempt
        if suite.observation_gap and (reason := suite.observation_gap(observation)):
            record["unsettled"] = reason
            if remote_attempt is not None:
                _write_atomic(floor_path, remote_attempt)
        if refusals and started_retries is not None:
            record["runner_s"] = time.perf_counter() - started_retries
        if identity is not None:
            _save_completion(run_dir, key, identity, record, refusals or [])
    except Exception as error:
        sys.stderr.write(f"trial {key}: failed ({type(error).__name__})\n")
        raise
    status = "unsettled" if "unsettled" in record else "ok"
    sys.stderr.write(f"trial {key}: {status} in {record['runner_s']:.2f}s\n")
    return record


@solver
def trial_solver(run_dir: str) -> Solver:
    """Returns the solver that runs the trial of each sample and stores its record in the sample."""
    root = Path(run_dir)
    plan = read_plan(root)
    invocation = _INVOCATION.get()
    suite = invocation.suite if invocation else load_suite(Path(plan["suite"]["path"]))
    if "cloud" in plan:
        config = CloudConfig.from_json(json.dumps(plan["cloud"]))
        suite = replace(suite, run=RemoteRunner(suite, config, plan["cloud_run_id"]))
    cases = {case.id: case for case in suite.cases}
    admission = TrialAdmission(invocation.concurrency if invocation else sys.maxsize)
    treatments = {arm: treatment(plan, arm) for arm in ARMS}
    keys = {
        arm: suite.capacity_key(value) if suite.capacity_key else ""
        for arm, value in treatments.items()
        if invocation is None or arm in invocation.pending_arms
    }

    async def solve(state: TaskState, generate: Generate) -> TaskState:
        arm = state.metadata["arm"]
        case = cases[state.metadata["case"]]
        repeat = state.metadata.get("repeat", state.epoch)
        key = trial_key(case.id, arm, repeat)
        if invocation and (saved := invocation.settled.get(key)):
            store().set(RECORD, saved.record)
            if saved.refusals:
                store().set(REFUSALS, saved.refusals)
            return state

        refusals: list[dict[str, object]] = []
        started: float | None = None

        async def measure() -> Record:
            nonlocal started
            if started is None:
                started = time.perf_counter()
            try:
                return await _measure_trial(
                    suite,
                    treatments[arm],
                    case,
                    arm,
                    repeat,
                    root,
                    identity=None if "cloud" in plan else state.metadata["identity"],
                    started_retries=started,
                    refusals=refusals,
                    invocation=invocation,
                    capacity=keys[arm],
                )
            except Throttled as error:
                refusals.append(error.refusal())
                store().set(REFUSALS, refusals)
                raise

        record = await admission.run(keys[arm], measure)
        store().set(RECORD, record)
        if "unsettled" in record:
            raise TrialFailure(record["unsettled"], "observation retained but not settled")
        return state

    return solve


@task
def paired_trials(run_dir: str) -> Task:
    """Returns the Inspect task of a planned run.

    Raises:
        EvalsError: The current suite no longer matches the saved plan.
    """
    plan, _ = verify_run(Path(run_dir))
    if plan["suite"].get("pair_order") == "balanced":
        # Inspect repeats one dataset order in every epoch. Explicit slots let the pair order vary.
        samples = [
            Sample(
                id=trial_key(case["id"], arm, repeat),
                input=case["id"],
                metadata={
                    "case": case["id"],
                    "arm": arm,
                    "identity": trial_identity(plan, case, arm),
                    "repeat": repeat,
                },
            )
            for repeat in range(1, plan["repeats"] + 1)
            for index, case in enumerate(plan["cases"])
            for arm in (ARMS if (index + repeat) % 2 else reversed(ARMS))
        ]
        return Task(dataset=samples, solver=trial_solver(run_dir))
    samples = [
        Sample(
            id=trial_identity(plan, case, arm),
            input=case["id"],
            metadata={"case": case["id"], "arm": arm, "identity": trial_identity(plan, case, arm)},
        )
        for case in plan["cases"]
        for arm in ARMS
    ]
    return Task(dataset=samples, solver=trial_solver(run_dir), epochs=plan["repeats"])


def _logs(run_dir: Path) -> list[str]:
    """Returns the Inspect logs of a run, newest first."""
    folder = run_dir / LOGS
    return [info.name for info in list_eval_logs(str(folder), formats=["eval"])] if folder.is_dir() else []


def execute(run_dir: Path, concurrency: int) -> None:
    """Runs every planned trial without a saved observation.

    The first call evaluates the whole plan. A later call retries the newest log, which recovers a log that a
    crash left open. A validated local completion covers the gap before Inspect saves the sample.

    Args:
        run_dir: Absolute path of the run directory.
        concurrency: The most trials that run at once.
    """
    plan, suite = verify_run(run_dir)
    logs = _logs(run_dir)
    planned = planned_trials(plan)
    rows = _results(run_dir, plan, logs[0] if logs else None, planned)
    slots = classify_trials(rows, planned)
    slots.require_compatible()
    settled = settled_trials(slots.clean)
    pending = planned.keys() - settled.keys()
    if not pending and logs:
        return
    pending_arms = frozenset(arm for arm in ARMS if any(f":{arm}:" in key for key in pending))
    if pending_arms and (suite.prepare or suite.setup):
        cases = {case.id: case for case in suite.cases}
        selected = [cases[entry["id"]] for entry in plan["cases"]]
        treatments = {arm: treatment(plan, arm) for arm in ARMS}
        try:
            if suite.setup:
                suite.setup(run_dir, selected, treatments, plan["repeats"], "cloud" in plan, pending_arms)
            if suite.prepare:
                suite.prepare(run_dir, selected, treatments, plan["repeats"])
        except Exception as error:
            raise EvalsError(f"could not prepare {suite.name}: {error}") from error
    log_dir = str(run_dir / LOGS)
    # A sleeping sample still occupies its Inspect slot. Let other accounts reach admission during the delay.
    samples = len(planned) if suite.capacity_key else concurrency
    token = _INVOCATION.set(_Invocation(suite, concurrency, pending_arms, settled, uuid4().hex))
    try:
        if logs:
            inspect_ai.eval_retry(
                logs[0], log_dir=log_dir, max_samples=samples, display="none", fail_on_error=False, ctl_server=False
            )
        else:
            inspect_ai.eval(
                paired_trials(run_dir=str(run_dir)),
                model=None,
                log_dir=log_dir,
                max_samples=samples,
                display="none",
                fail_on_error=False,
                ctl_server=False,
            )
    finally:
        _INVOCATION.reset(token)


@dataclass(frozen=True)
class TrialRow:
    """One trial from the newest Inspect log or a validated local completion.

    Attributes:
        key: The trial key.
        identity: The trial identity that the sample was planned with.
        record: The record of a successful trial, or None.
        error: The error of a failed trial, or None.
        retried: The sample contains a provider refusal before its final attempt.
        resumed: The successful trial also had attempts before this invocation.
        refusals: Structured provider refusals saved with this sample, in attempt order.
    """

    key: str
    identity: str
    record: Record | None
    error: str | None
    retried: bool = False
    resumed: bool = False
    refusals: tuple[Mapping[str, object], ...] = ()


_SlotRow = TypeVar("_SlotRow", _Result, TrialRow)


def settled_trials(rows: Mapping[str, _SlotRow]) -> dict[str, _SlotRow]:
    """Select reusable observations, excluding retained evidence from explicitly unsettled trials."""
    return {key: row for key, row in rows.items() if row.record is not None and "unsettled" not in row.record}


@dataclass(frozen=True)
class TrialSlots(Generic[_SlotRow]):
    """Partition the saved rows before they are reused, graded, or compared."""

    clean: dict[str, _SlotRow]
    missing: list[str]
    duplicated: list[str]
    drifted: list[str]
    unplanned: list[str]

    def require_compatible(self) -> None:
        """Refuse resume before Inspect can reuse or erase conflicting samples."""
        conflicts = sorted(set(self.duplicated + self.drifted + self.unplanned))
        if conflicts:
            raise EvalsError(f"saved trial slots conflict: {', '.join(conflicts)}; refusing to resume")


def classify_trials(rows: Sequence[_SlotRow], planned: dict[str, str]) -> TrialSlots[_SlotRow]:
    """Find unique compatible rows and name missing, duplicated, drifted or unplanned slots."""
    by_key: dict[str, list[_SlotRow]] = defaultdict(list)
    for row in rows:
        by_key[row.key].append(row)
    return TrialSlots(
        clean={
            key: found[0]
            for key, found in by_key.items()
            if key in planned and len(found) == 1 and found[0].identity == planned[key]
        },
        missing=[key for key in planned if key not in by_key],
        duplicated=sorted(key for key, found in by_key.items() if len(found) > 1),
        drifted=sorted(
            key
            for key, found in by_key.items()
            if key in planned and any(row.identity != planned[key] for row in found)
        ),
        unplanned=sorted(by_key.keys() - planned.keys()),
    )


class Attempt(TypedDict):
    """One Inspect log of a run, with private failure details only for opted-in report callbacks."""

    log: str
    status: str
    trials: int
    failed: list[str]
    failure_reasons: NotRequired[dict[str, str]]


def _results(root: Path, plan: Plan, log: str | None, planned: dict[str, str]) -> list[_Result]:
    rows: list[_Result] = []
    samples = (read_eval_log(log).samples or []) if log else []
    for sample in samples:
        record: Record | None = sample.store.get(RECORD)
        if sample.error and (record is None or "unsettled" not in record):
            record = None
        key = trial_key(sample.metadata["case"], sample.metadata["arm"], sample.metadata.get("repeat", sample.epoch))
        error = sample.error.message if sample.error else None
        if record is None:
            error = error or "no observation saved"
        rows.append(_Result(key, sample.metadata["identity"], record, sample.store.get(REFUSALS, []), error))
    slots = classify_trials(rows, planned)
    if "cloud" not in plan and (root / _COMPLETIONS).is_dir():
        recoverable = (*slots.missing, *(key for key, row in slots.clean.items() if row.record is None))
        recovered = {
            key: saved for key in recoverable if (saved := _read_completion(root, key, planned[key])) is not None
        }
        slots.clean.update(recovered)
        for index, row in enumerate(rows):
            if row.key in recovered:
                rows[index] = recovered.pop(row.key)
        rows.extend(recovered.values())
    for row in slots.clean.values():
        if row.record is None:
            continue
        folder = root / row.record["artifacts"]
        case, arm, repeat = row.key.split(":")
        try:
            if (
                folder.resolve().parent != root.resolve() / TRIALS / case / arm / repeat
                or artifact_digest(folder) != row.record["artifact_digest"]
            ):
                raise ValueError("artifact path or digest mismatch")
        except (EvalsError, ValueError, OSError) as error:
            raise EvalsError(f"saved artifacts changed for {row.key}; refusing to reuse the trial") from error
    return rows


def read_trials(run_dir: Path) -> tuple[str | None, list[TrialRow]]:
    """Returns the newest Inspect log name and the reconciled trial rows."""
    logs = _logs(run_dir)
    if not logs and not (run_dir / _COMPLETIONS).is_dir():
        return None, []
    log = logs[0] if logs else None
    plan = read_plan(run_dir)
    rows = [
        TrialRow(
            row.key,
            row.identity,
            row.record,
            row.error,
            bool(row.refusals),
            # An account hold fails queued samples without launching them. Only launches advance this number.
            row.record is not None and Path(row.record["artifacts"]).name != _attempt_name(len(row.refusals) + 1),
            tuple(row.refusals),
        )
        for row in _results(run_dir, plan, log, planned_trials(plan))
    ]
    return Path(log).name if log else None, rows


def history(run_dir: Path, *, include_failure_reasons: bool = False) -> list[Attempt]:
    """Return attempts oldest first; include raw Inspect error messages only when requested in memory."""
    attempts: list[Attempt] = []
    for name in reversed(_logs(run_dir)):
        log = read_eval_log(name, header_only=True)
        samples = read_eval_log_sample_summaries(name)
        failures = [
            (
                trial_key(sample.metadata["case"], sample.metadata["arm"], sample.metadata.get("repeat", sample.epoch)),
                sample.error,
            )
            for sample in samples
            if sample.error
        ]
        attempt: Attempt = {
            "log": Path(name).name,
            "status": log.status,
            "trials": len(samples),
            "failed": [key for key, _ in failures],
        }
        if include_failure_reasons:
            attempt["failure_reasons"] = dict(failures)
        attempts.append(attempt)
    return attempts
