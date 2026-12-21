"""Runs planned trials as an Inspect AI task and reads them back from its logs.

Inspect owns scheduling, repeats (epochs), logs, and selective retry. A retry recreates the task through
`paired_trials`, which checks the run identity first, because Inspect itself reuses a saved sample by its id
even when the sample's input changed.
"""

import hashlib
import json
import sys
import time
from dataclasses import dataclass, replace
from pathlib import Path
from typing import TypedDict

import inspect_ai
from inspect_ai import Task, task
from inspect_ai.dataset import Sample
from inspect_ai.log import list_eval_logs, read_eval_log, read_eval_log_sample_summaries
from inspect_ai.solver import Generate, Solver, TaskState, solver
from inspect_ai.util import store

from paired_evals import ARMS, JSON, Arm, Case, EvalsError, Observation, Suite, Treatment, Trial
from paired_evals.fargate import CloudConfig
from paired_evals.planning import load_suite, read_plan, treatment, trial_identity, trial_key, verify_run
from paired_evals.remote import RemoteRunner

RECORD = "paired_evals.record"
LOGS = "logs"
TRIALS = "trials"


class Record(TypedDict):
    """What a successful trial saved in its Inspect sample."""

    observation: JSON
    billed_usd: float | None
    equivalent_usd: float | None
    wall_s: float | None
    runner_s: float
    artifacts: str
    artifact_digest: str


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


async def run_trial(suite: Suite, treatment: Treatment, case: Case, arm: Arm, repeat: int, run_dir: Path) -> Record:
    """Runs one trial in a new artifact directory and returns its record.

    Args:
        suite: The suite whose runner measures the trial.
        treatment: The treatment of ``arm``.
        case: The case to measure.
        arm: The side of the comparison.
        repeat: Repeat number, starting at 1.
        run_dir: The run directory that holds the artifact directories.

    Returns:
        The record that a grade reads: ``observation``, ``billed_usd``, ``equivalent_usd``, ``wall_s`` from the
        observation, ``runner_s`` that this call measured, and ``artifacts``, the attempt's directory relative to
        ``run_dir``.

    Raises:
        Exception: What the runner raised, or TypeError when it returned no JSON-serializable `Observation`.
    """
    key = trial_key(case.id, arm, repeat)
    attempts = run_dir / TRIALS / case.id / arm / str(repeat)
    attempts.mkdir(mode=0o700, parents=True, exist_ok=True)
    artifacts = attempts / f"attempt-{sum(1 for _ in attempts.iterdir()) + 1}"
    artifacts.mkdir(mode=0o700)
    started = time.perf_counter()
    try:
        observation = await suite.run(
            Trial(case=case, arm=arm, treatment=treatment, repeat=repeat, artifacts=artifacts)
        )
        if not isinstance(observation, Observation):
            raise TypeError(f"the runner returned {type(observation).__name__}, not Observation")
        data = json.loads(json.dumps(observation.data, allow_nan=False))
    except Exception as error:
        sys.stderr.write(f"trial {key}: failed ({type(error).__name__})\n")
        raise
    runner_s = time.perf_counter() - started
    sys.stderr.write(f"trial {key}: ok in {runner_s:.2f}s\n")
    return {
        "observation": data,
        "billed_usd": observation.billed_usd,
        "equivalent_usd": observation.equivalent_usd,
        "wall_s": observation.wall_s,
        "runner_s": runner_s,
        "artifacts": str(artifacts.relative_to(run_dir)),
        "artifact_digest": artifact_digest(artifacts),
    }


@solver
def trial_solver(run_dir: str) -> Solver:
    """Returns the solver that runs the trial of each sample and stores its record in the sample."""
    root = Path(run_dir)
    plan = read_plan(root)
    suite = load_suite(Path(plan["suite"]["path"]))
    if "cloud" in plan:
        config = CloudConfig.from_json(json.dumps(plan["cloud"]))
        suite = replace(suite, run=RemoteRunner(suite, config, plan["cloud_run_id"]))
    cases = {case.id: case for case in suite.cases}

    async def solve(state: TaskState, generate: Generate) -> TaskState:
        arm = state.metadata["arm"]
        case = cases[state.metadata["case"]]
        store().set(RECORD, await run_trial(suite, treatment(plan, arm), case, arm, state.epoch, root))
        return state

    return solve


@task
def paired_trials(run_dir: str) -> Task:
    """Returns the Inspect task of a planned run: one sample per case and arm, one epoch per repeat.

    Raises:
        EvalsError: The current suite no longer matches the saved plan.
    """
    plan, _ = verify_run(Path(run_dir))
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
    """Runs every trial of the run that has no successful sample yet.

    The first call evaluates the whole plan. A later call retries the newest log, which recovers a log that a
    crash left open and runs only its failed and missing samples, so a settled trial never runs again.

    Args:
        run_dir: Absolute path of the run directory.
        concurrency: The most trials that run at once.
    """
    plan, suite = verify_run(run_dir)
    if suite.prepare:
        cases = {case.id: case for case in suite.cases}
        try:
            suite.prepare(
                run_dir,
                [cases[entry["id"]] for entry in plan["cases"]],
                {arm: treatment(plan, arm) for arm in ARMS},
                plan["repeats"],
            )
        except Exception as error:
            raise EvalsError(f"could not prepare {suite.name}: {error}") from error
    log_dir = str(run_dir / LOGS)
    logs = _logs(run_dir)
    if logs:
        inspect_ai.eval_retry(
            logs[0], log_dir=log_dir, max_samples=concurrency, display="none", fail_on_error=False, ctl_server=False
        )
    else:
        inspect_ai.eval(
            paired_trials(run_dir=str(run_dir)),
            model=None,
            log_dir=log_dir,
            max_samples=concurrency,
            display="none",
            fail_on_error=False,
            ctl_server=False,
        )


@dataclass(frozen=True)
class TrialRow:
    """One trial as the newest log saved it.

    Attributes:
        key: The trial key.
        identity: The trial identity that the sample was planned with.
        record: The record of a successful trial, or None.
        error: The error of a failed trial, or None.
    """

    key: str
    identity: str
    record: Record | None
    error: str | None


class Attempt(TypedDict):
    """One Inspect log of a run: its status and its failed trial keys."""

    log: str
    status: str
    trials: int
    failed: list[str]


def read_trials(run_dir: Path) -> tuple[str | None, list[TrialRow]]:
    """Returns the file name of the newest log of a run and its trials, or None and no trials."""
    logs = _logs(run_dir)
    if not logs:
        return None, []
    rows = []
    for sample in read_eval_log(logs[0]).samples or []:
        record: Record | None = None if sample.error else sample.store.get(RECORD)
        key = trial_key(sample.metadata["case"], sample.metadata["arm"], sample.epoch)
        error = sample.error.message if sample.error else None
        if record is None:
            error = error or "no observation saved"
        else:
            folder = (run_dir / record["artifacts"]).resolve()
            if (
                not folder.is_relative_to(run_dir.resolve() / TRIALS)
                or artifact_digest(folder) != record["artifact_digest"]
            ):
                raise EvalsError(f"saved artifacts changed for {key}; refusing to reuse the trial")
        rows.append(TrialRow(key, sample.metadata["identity"], record, error))
    return Path(logs[0]).name, rows


def history(run_dir: Path) -> list[Attempt]:
    """Returns every attempt of a run, oldest first, with its status and its failed trial keys."""
    attempts: list[Attempt] = []
    for name in reversed(_logs(run_dir)):
        log = read_eval_log(name, header_only=True)
        samples = read_eval_log_sample_summaries(name)
        attempts.append(
            {
                "log": Path(name).name,
                "status": log.status,
                "trials": len(samples),
                "failed": [trial_key(s.metadata["case"], s.metadata["arm"], s.epoch) for s in samples if s.error],
            }
        )
    return attempts
