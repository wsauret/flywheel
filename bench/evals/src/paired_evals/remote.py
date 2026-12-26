"""Send only trial selectors to a prebuilt worker. Suite code and inputs belong to the image."""

import asyncio
import os
from dataclasses import asdict
from functools import partial
from pathlib import Path
from typing import cast

from paired_evals import ARMS, JSON, EvalsError, Observation, Suite, Treatment, Trial
from paired_evals.fargate import CloudConfig, Fargate, work
from paired_evals.planning import case_identity, digest, load_suite, trial_key


def trial_request(suite: Suite, trial: Trial) -> dict[str, object]:
    """Return the selectors and content fingerprints for one trial, without controller paths or case data."""
    if suite.local_only:
        raise EvalsError(f"{suite.name} requires local execution")
    return {
        "suite": suite.name,
        "version": suite.version,
        "case": case_identity(trial.case),
        "arm": trial.arm,
        "repeat": trial.repeat,
        "ref": trial.treatment.ref,
        "settings": dict(trial.treatment.settings),
        "identity": digest(trial.treatment.identity),
        **({"pinned": trial.treatment.identity} if suite.resolve_worker else {}),
    }


class RemoteRunner:
    """Dispatch each trial through one controller with a shared limit on active workers."""

    def __init__(self, suite: Suite, config: CloudConfig, run_id: str) -> None:
        """Bind this run to its private storage prefix and immutable task definition revision."""
        self.suite = suite
        self.controller = Fargate(config)
        self.run_id = run_id

    async def __call__(self, trial: Trial) -> Observation:
        """Download the trial observation and artifact files for local grading."""
        observation, _ = await self.measure(trial)
        return observation

    async def measure(self, trial: Trial, *, after_attempt: int = 0) -> tuple[Observation, int | None]:
        """Return a downloaded observation and its immutable remote attempt number."""
        request = trial_request(self.suite, trial)
        key = digest(trial_key(trial.case.id, trial.arm, trial.repeat))
        export = self.suite.cloud_auth
        attempts: list[int] = []
        result = await self.controller.run(
            self.run_id,
            key,
            request,
            trial.artifacts,
            auth=partial(export, trial) if export else None,
            after_attempt=after_attempt,
            selected_attempt=attempts.append,
            case=trial.case.id,
        )
        # The transport decoded a JSON object. Observation validates the numeric fields, including explicit nulls.
        return Observation(
            data=cast(JSON, result["data"]),
            billed_usd=cast(float | None, result["billed_usd"]),
            equivalent_usd=cast(float | None, result["equivalent_usd"]),
            wall_s=cast(float | None, result["wall_s"]),
            # A result that an older worker image saved has no counts.
            requests_by_provider=cast(dict[str, int] | None, result.get("requests_by_provider")),
        ), attempts[0] if attempts else None


def run_worker(bucket: str, key: str) -> None:
    """Execute the selected trial using only the trusted suite installed in this image."""
    path = os.environ.get("PAIRED_EVALS_SUITE")
    if not path:
        raise EvalsError("Worker image must set PAIRED_EVALS_SUITE to the installed suite file")
    suite = load_suite(Path(path).resolve())
    work(bucket, key, lambda request, directory: execute_request(suite, request, directory))


def execute_request(suite: Suite, request: dict[str, object], directory: Path) -> dict[str, object]:
    """Re-resolve the trial against the worker's suite and execute only an exact match.

    Args:
        suite: Trusted suite supplied by the image, never selected by the remote request.
        request: Selectors saved by the controller.
        directory: Private artifact directory for this attempt.

    Returns:
        The observation and its accounting, for grading by the controller.

    Raises:
        EvalsError: The request is malformed or the worker would run a different trial.
    """
    arm = next((side for side in ARMS if side == request.get("arm")), None)
    repeat = request.get("repeat")
    ref, settings = request.get("ref"), request.get("settings")
    if (
        arm is None
        or not isinstance(repeat, int)
        or isinstance(repeat, bool)
        or repeat < 1
        or not isinstance(ref, str)
        or not isinstance(settings, dict)
        or not all(isinstance(k, str) and isinstance(v, str) for k, v in settings.items())
    ):
        raise EvalsError("invalid remote trial selectors")
    case = next((c for c in suite.cases if case_identity(c) == request.get("case")), None)
    if (
        case is None
        or suite.local_only
        or suite.name != request.get("suite")
        or suite.version != request.get("version")
    ):
        raise EvalsError("worker suite or case does not match the plan")
    if suite.resolve_worker:
        if "pinned" not in request or digest(request["pinned"]) != request.get("identity"):
            raise EvalsError("worker treatment pin does not match the plan")
        identity = suite.resolve_worker(ref, settings, cast(JSON, request["pinned"]))
    else:
        identity = suite.resolve(ref, settings)
    treatment = Treatment(ref, settings, identity)
    trial = Trial(case, arm, treatment, repeat, directory)
    if trial_request(suite, trial) != request:
        raise EvalsError("worker treatment does not match the plan")

    async def measure() -> dict[str, object]:
        return asdict(await suite.run(trial))

    return asyncio.run(measure())
