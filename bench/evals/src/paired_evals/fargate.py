"""Run each trial in its own disposable ECS Fargate task, with a private S3 prefix for trial data.

The controller, `Fargate.run`, launches one task per trial attempt from a preconfigured task definition that is pinned
to a revision. The container command is only `["worker", bucket, request_key]`, so ECS never carries the request, a
secret, or a label. The image entry point must be `evals`, so that the task runs `evals worker BUCKET KEY`, and that
command calls `work` with the trusted `execute` function of the image. This module provisions nothing.

Each trial has numbered attempts. S3 layout under `s3://{bucket}/{prefix}/{run_id}/{trial_id}/{attempt}/`:

- `request.json`: the request. The controller writes it once before the launch and refuses a different request.
- `auth-ready`: for an SSM handoff only, the controller prepared the parameter before submitting RunTask.
- `launch.json`: the controller's authoritative launch state: the task ARN, the launch time, and the terminal record
  with the exit code, if known. The controller writes it after RunTask returns and again when the attempt finishes.
- `claim.json`: the worker creates it with a conditional write after it read the request and before it executes, so
  an attempt executes at most once.
- `artifacts/{path}`: the files that `execute` left in its directory.
- `result.json`: `{"result": {...}, "artifacts": [{"path", "size", "sha256"}]}`. The worker writes it last.
- `refusal.json`: instead of a result, why the attempt was not measured, with the same `artifacts` list. A provider
  refusal holds `kind` and `retry_after_s`; a known failure holds `kind` and `stage`. The worker writes it last. Only a
  confirmed zero exit with no result can signal a throttle. The next attempt gets its own claim and launch token.

The RunTask client token derives from the attempt location, so every RunTask call for an attempt, also from a later
controller that lost the launch record, names the same task. A result counts only after ECS confirmed a zero exit
code. Normal polling can finish before task `STOPPED` only during `DEPROVISIONING`, when ECS reports the configured
worker container as `STOPPED` with exit code `0`. Result and artifact checks still apply. A requested stop still
uses the full task stop check.

Recovery with the same ids reads the newest attempt: a running task is attached, a result with a confirmed zero exit
is reused, and a result without one is a failure that is never scored and never executed again. An attempt that
stopped without a result, also after a cancellation, gives the next attempt. Attempts never touch each other's objects.

Permissions: the controller needs `ecs:RunTask`, `ecs:DescribeTasks`, `ecs:StopTask`, `iam:PassRole` for the roles of
the task definition, and `s3:GetObject`, `s3:PutObject`, and `s3:ListBucket` on the prefix. Without `s3:ListBucket`,
S3 reports a missing key as access denied, which fails the trial. The task role needs `s3:GetObject` and
`s3:PutObject` on the prefix. The image needs a writable temporary directory.

Limits:

- A request or result document holds at most 16 MiB. A trial uploads at most 1000 artifact files and 1 GiB.
- The worker refuses symlinks and other non-regular files in the artifact directory.
- `max_task_seconds` bounds the cloud lifetime of a task. The controller then stops the task as an infrastructure
  failure. It is a guard against stuck workers, not a grading time limit.
- A failed DescribeTasks call or a task that ECS does not report yet keeps the trial waiting and its admission slot
  taken. ECS reports a stopped task for at least one hour. A task that ECS does not report 5 minutes after its launch
  is gone, and its exit code stays unknown, so its result is never scored.
- When a launch fails before its ARN is recorded, or ECS does not confirm a stop within 10 minutes, a task can run
  that the controller does not track. The controller then launches nothing more. A later run reconciles the launch
  through its client token, provided that ECS still honors the token. Recovery never reissues a revoked snapshot.
  If the recovered task starts without one, it fails without measuring, and a resume starts a fresh attempt.
"""

import asyncio
import contextlib
import functools
import hashlib
import json
import logging
import os
import re
import secrets
import shutil
import tempfile
import time
from collections.abc import Callable, Generator, Mapping
from dataclasses import asdict, dataclass, fields, replace
from pathlib import Path
from typing import Literal, Self

import anyio
import anyio.to_thread
import boto3
from botocore.client import BaseClient
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

from paired_evals import EvalsError, Throttled, TrialFailure, cloud_auth

LOGGER = logging.getLogger(__name__)

MAX_DOCUMENT_BYTES = 16 * 1024 * 1024
MAX_ARTIFACT_FILES = 1000
MAX_ARTIFACT_BYTES = 1024 * 1024 * 1024
_CHUNK_BYTES = 1024 * 1024
_DESCRIBE_LIMIT = 100
_STOP_WAIT_SECONDS = 600
# ECS reports a new task within seconds and keeps a stopped task for at least an hour, so a task that it does not
# report this long after its launch is gone.
_CONSISTENCY_SECONDS = 300
_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
_PINNED = re.compile(r"(arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task-definition/)?[A-Za-z0-9_-]{1,255}:[1-9]\d*")
_SHA256 = re.compile(r"[0-9a-f]{64}")
# Adaptive retries pace RunTask under the Fargate launch rate limit. The SDK keeps one RunTask client token across
# its retries, so a retried launch never starts a second task.
# Adaptive retries pace RunTask under the Fargate launch rate limit.
_CLIENT = Config(retries={"mode": "adaptive", "total_max_attempts": 10}, max_pool_connections=50)

FailureKind = Literal["aws", "launch", "task", "result", "claimed"]
Execute = Callable[[dict[str, object], Path], dict[str, object]]


class CloudTrialError(Exception):
    """An infrastructure failure of one cloud trial. It is never a scored product outcome.

    Attributes:
        kind: `aws` for a failed AWS call, `launch` for RunTask failures, `task` for a task that stopped without a
            zero exit code, `result` for a missing or invalid result, and `claimed` for a worker that found the
            attempt claimed by another worker.
        detail: A description without request or artifact content.
        task_arn: The ECS task, when one is known.
        exit_code: The exit code of the worker container, when ECS reported one.
    """

    def __init__(
        self, kind: FailureKind, detail: str, *, task_arn: str | None = None, exit_code: int | None = None
    ) -> None:
        """Create the error.

        Args:
            kind: The failure class.
            detail: A description without request or artifact content.
            task_arn: The ECS task, when one is known.
            exit_code: The exit code of the worker container, when ECS reported one.
        """
        super().__init__(f"{kind}: {detail}")
        self.kind = kind
        self.detail = detail
        self.task_arn = task_arn
        self.exit_code = exit_code

    def __repr__(self) -> str:
        """Retain the cloud failure kind and observed exit without the task ARN or detail."""
        detail: str = self.kind
        if self.kind == "task" and self.exit_code is not None:
            detail = f"{self.kind}: the task stopped with exit code {self.exit_code}"
        return f"CloudTrialError({detail!r})"


@dataclass(frozen=True)
class CloudConfig:
    """Preconfigured AWS resources for cloud trials. Construction validates the settings and calls no AWS API.

    Attributes:
        region: The AWS region of the cluster and the bucket.
        cluster: The ECS cluster name or ARN.
        task_definition: The task definition pinned as `family:revision` or its full ARN.
        container: The container in the task definition that runs `evals`.
        subnets: The task subnets.
        security_groups: The task security groups.
        assign_public_ip: Whether the task gets a public IP address.
        bucket: The private bucket that holds requests, results, and artifacts.
        prefix: The key prefix in the bucket, without leading or trailing slashes.
        max_tasks: The most tasks that one `Fargate` keeps running at once.
        poll_seconds: The interval between task status checks.
        max_task_seconds: The longest time that a task may run before the controller stops it as an infrastructure
            failure. The default suits long agent jobs.
        auth_parameter_prefix: Optional absolute SSM path for short-lived, attempt-specific auth snapshots.
        case_task_definitions: Optional task definition of each case id that needs its own worker, pinned like
            `task_definition`. Every other case uses `task_definition`.
    """

    region: str
    cluster: str
    task_definition: str
    container: str
    subnets: tuple[str, ...]
    security_groups: tuple[str, ...]
    assign_public_ip: bool
    bucket: str
    prefix: str
    max_tasks: int = 100
    poll_seconds: float = 10.0
    max_task_seconds: float = 24 * 60 * 60
    auth_parameter_prefix: str | None = None
    case_task_definitions: Mapping[str, str] | None = None

    def __post_init__(self) -> None:
        """Refuse settings that could launch an unpinned task or write outside the prefix.

        Raises:
            ValueError: When a setting is missing, has the wrong type, or is unsafe.
        """
        for name in ("region", "cluster", "container", "bucket"):
            if not isinstance(getattr(self, name), str) or not getattr(self, name):
                raise ValueError(f"{name} must be a non-empty string")
        if not isinstance(self.task_definition, str) or not _PINNED.fullmatch(self.task_definition):
            raise ValueError("task_definition must be pinned as family:revision or its ARN")
        if self.case_task_definitions is not None and (
            not isinstance(self.case_task_definitions, dict)
            or not all(
                isinstance(case, str) and case and isinstance(pin, str) and _PINNED.fullmatch(pin)
                for case, pin in self.case_task_definitions.items()
            )
        ):
            raise ValueError("case_task_definitions must map case ids to pinned task definitions")
        for name in ("subnets", "security_groups"):
            value = getattr(self, name)
            if not isinstance(value, tuple) or not value or not all(isinstance(item, str) and item for item in value):
                raise ValueError(f"{name} must be a non-empty list of strings")
        if not isinstance(self.assign_public_ip, bool):
            raise ValueError("assign_public_ip must be true or false")
        if not isinstance(self.prefix, str) or any(part in ("", ".", "..") for part in self.prefix.split("/")):
            raise ValueError("prefix must be key segments without empty, '.', or '..' parts")
        if self.auth_parameter_prefix is not None and not cloud_auth.valid_prefix(self.auth_parameter_prefix):
            raise ValueError("auth_parameter_prefix must be an absolute SSM parameter path")
        if isinstance(self.max_tasks, bool) or not isinstance(self.max_tasks, int) or self.max_tasks < 1:
            raise ValueError("max_tasks must be a positive integer")
        for name in ("poll_seconds", "max_task_seconds"):
            value = getattr(self, name)
            if isinstance(value, bool) or not isinstance(value, int | float) or value <= 0:
                raise ValueError(f"{name} must be a positive number")

    def to_json(self) -> str:
        """Serialize the config.

        Returns:
            A JSON object with sorted keys.
        """
        data = asdict(self)
        # An absent option keeps the config, and so the identity of a plan, that an earlier version wrote.
        for name in ("auth_parameter_prefix", "case_task_definitions"):
            if data[name] is None:
                del data[name]
        return json.dumps(data, sort_keys=True)

    @classmethod
    def from_json(cls, text: str) -> Self:
        """Read a config that `to_json` wrote.

        Args:
            text: A JSON object with the field names of this class.

        Returns:
            The validated config.

        Raises:
            ValueError: When the JSON or a setting is invalid.
            TypeError: When a field is unknown or missing.
        """
        data = json.loads(text)
        if not isinstance(data, dict):
            raise ValueError("cloud config must be a JSON object")
        for name in ("subnets", "security_groups"):
            if isinstance(data.get(name), list):
                data[name] = tuple(data[name])
        return cls(**data)


@dataclass(frozen=True)
class _Trial:
    """The S3 namespace of one attempt of a trial."""

    bucket: str
    root: str

    @property
    def request(self) -> str:
        return f"{self.root}request.json"

    @property
    def launch(self) -> str:
        return f"{self.root}launch.json"

    @property
    def claim(self) -> str:
        return f"{self.root}claim.json"

    @property
    def auth_ready(self) -> str:
        return f"{self.root}auth-ready"

    @property
    def result(self) -> str:
        return f"{self.root}result.json"

    @property
    def refusal(self) -> str:
        return f"{self.root}refusal.json"

    def artifact(self, path: str) -> str:
        return f"{self.root}artifacts/{path}"

    @property
    def token(self) -> str:
        return hashlib.sha256(f"s3://{self.bucket}/{self.root}".encode()).hexdigest()[:32]


@dataclass(frozen=True)
class _Launch:
    """The content of `launch.json`. `arn` is None when RunTask started no task."""

    arn: str | None
    launched: float
    stopped: bool = False
    exit_code: int | None = None
    reason: str = ""

    @classmethod
    def parse(cls, document: bytes) -> Self:
        try:
            data = json.loads(document)
        except ValueError:
            data = None
        if not isinstance(data, dict) or set(data) != {field.name for field in fields(cls)}:
            raise CloudTrialError("result", "launch.json is invalid")
        record = cls(**data)
        if not (
            isinstance(record.arn, str | None)
            and isinstance(record.launched, int | float)
            and isinstance(record.stopped, bool)
            and (record.exit_code is None or isinstance(record.exit_code, int))
            and isinstance(record.reason, str)
        ):
            raise CloudTrialError("result", "launch.json is invalid")
        return record

    def failure(self) -> CloudTrialError | None:
        if self.exit_code == 0:
            return None
        return CloudTrialError(
            "task",
            f"the task stopped with exit code {self.exit_code}, {self.reason}".strip(),
            task_arn=self.arn,
            exit_code=self.exit_code,
        )


@dataclass(frozen=True)
class _Artifact:
    path: str
    size: int
    sha256: str


class Fargate:
    """Run trials on ECS Fargate, one task per trial attempt, with bounded admission."""

    def __init__(self, config: CloudConfig) -> None:
        """Create AWS clients from the default credential chain. Sends no request.

        Args:
            config: The preconfigured resources.
        """
        self._config = config
        self._ecs = boto3.client("ecs", region_name=config.region, config=_CLIENT)
        self._s3 = boto3.client("s3", region_name=config.region, config=_CLIENT)
        self._admission = anyio.Semaphore(config.max_tasks)
        self._waiting: dict[str, tuple[float, anyio.Event, list[dict], bool]] = {}
        self._polling = False
        # Why this controller launches nothing more: a task may run that it does not track.
        self._halted: str | None = None

    async def run(
        self,
        run_id: str,
        trial_id: str,
        request: dict[str, object],
        directory: Path,
        *,
        auth: Callable[[], bytes] | None = None,
        after_attempt: int = 0,
        selected_attempt: Callable[[int], None] | None = None,
        case: str | None = None,
    ) -> dict[str, object]:
        """Execute one trial in its own task, or recover it from an earlier controller of the same run.

        Cancellation stops the task and waits until ECS confirms the stop, so a resumed run never overlaps it.

        Args:
            run_id: The identifier of the run, unique per run and the same on resume.
            trial_id: The hashed identifier of the trial within the run.
            request: The JSON request for the worker. It must hold no secret or label.
            directory: The local folder that receives the artifact files of the trial, also when the worker reported
                a refusal or an unmeasured stage.
            auth: Export the planned snapshot only on a new attempt when the config enables SSM auth.
            after_attempt: Skip through a completed result that the controller already found unmeasurable.
            selected_attempt: Receive the exact namespace number after its result and artifacts are fetched.
            case: The case id that selects an entry of `case_task_definitions`.

        Returns:
            The result that the worker's `execute` returned.

        Raises:
            ValueError: When an id is unsafe, the request is not JSON within the size limit, or an earlier controller
                stored a different request for the same ids.
            CloudTrialError: When the trial failed for an infrastructure reason. Never score it.
            Throttled: The worker reported a provider refusal instead of a result.
            TrialFailure: The worker reported a known unmeasured stage.
        """
        for name, value in (("run_id", run_id), ("trial_id", trial_id)):
            if not isinstance(value, str) or not _ID.fullmatch(value):
                raise ValueError(f"{name} must match {_ID.pattern}")
        root = f"{self._config.prefix}/{run_id}/{trial_id}/"
        if self._config.auth_parameter_prefix is not None:
            request = request | {cloud_auth.AUTH_REQUEST: True}
        body = _encode(request)
        task_definition = (self._config.case_task_definitions or {}).get(case or "", self._config.task_definition)
        async with self._admission:
            attempt, record = await self._start(root, body, auth, after_attempt, task_definition)
            if not record.stopped:
                record = await self._wait(attempt, record)
            failure = record.failure()
            if failure is not None:
                raise failure
            result = await anyio.to_thread.run_sync(self._fetch, attempt, directory)
            if selected_attempt is not None:
                selected_attempt(int(attempt.root.rstrip("/").rsplit("/", 1)[1]))
            return result

    async def _start(
        self, root: str, body: bytes, auth: Callable[[], bytes] | None, after_attempt: int, task_definition: str
    ) -> tuple[_Trial, _Launch]:
        # The launch runs as its own task, so neither an asyncio nor an AnyIO cancellation loses the task it starts.
        launch = asyncio.ensure_future(
            anyio.to_thread.run_sync(self._attempt, root, body, auth, after_attempt, task_definition)
        )
        try:
            return await asyncio.shield(launch)
        except asyncio.CancelledError:
            with anyio.CancelScope(shield=True), contextlib.suppress(CloudTrialError, ValueError):
                attempt, record = await asyncio.shield(launch)
                if not record.stopped:
                    await self._stop(attempt, record, "paired-evals cancelled this trial")
            raise

    def _attempt(
        self, root: str, body: bytes, auth: Callable[[], bytes] | None, after_attempt: int, task_definition: str
    ) -> tuple[_Trial, _Launch]:
        number = after_attempt + 1
        with _aws_errors():
            while True:
                attempt = _Trial(self._config.bucket, f"{root}{number}/")
                document = _read(self._s3, attempt.bucket, attempt.launch)
                record = None if document is None else _Launch.parse(document)
                matches = (
                    _put_once(self._s3, attempt.bucket, attempt.request, body)
                    if record is None
                    else _read(self._s3, attempt.bucket, attempt.request) == body
                )
                if not matches:
                    raise ValueError(f"{attempt.request} holds a different request; start a new run")
                if record is None or not record.stopped or _exists(self._s3, attempt.bucket, attempt.result):
                    return attempt, record or self._launch(attempt, auth, task_definition)
                LOGGER.debug("Attempt %s stopped without a result", attempt.root)
                number += 1

    def _launch(self, attempt: _Trial, auth: Callable[[], bytes] | None, task_definition: str) -> _Launch:
        if self._halted is not None:
            raise CloudTrialError("aws", self._halted)
        config = self._config
        # botocore reads AWS_DEFAULT_REGION, not AWS_REGION, so name the bucket region here.
        environment = [{"name": "AWS_DEFAULT_REGION", "value": config.region}]
        if parameter := self._parameter(attempt):
            self._stage_auth(attempt, parameter, auth)
            environment.append({"name": cloud_auth.AUTH_ENV, "value": parameter})
        tasks = []
        try:
            with _aws_errors():
                response = self._ecs.run_task(
                    cluster=config.cluster,
                    taskDefinition=task_definition,
                    count=1,
                    launchType="FARGATE",
                    clientToken=attempt.token,
                    networkConfiguration={
                        "awsvpcConfiguration": {
                            "subnets": list(config.subnets),
                            "securityGroups": list(config.security_groups),
                            "assignPublicIp": "ENABLED" if config.assign_public_ip else "DISABLED",
                        }
                    },
                    overrides={
                        "containerOverrides": [
                            {
                                "name": config.container,
                                "command": ["worker", attempt.bucket, attempt.request],
                                "environment": environment,
                            }
                        ]
                    },
                )
                tasks = response.get("tasks") or []
                record = _Launch(tasks[0]["taskArn"] if tasks else None, time.time(), stopped=not tasks)
                self._save(attempt, record)
        except CloudTrialError as error:
            self._halted = f"admission halted: the launch of {attempt.root} failed before its task was recorded"
            LOGGER.warning("Halted admission: launch of %s failed: %s", attempt.root, error.detail)
            raise
        finally:
            if not tasks:
                self._discard_auth(attempt)
        if record.arn is None:
            failures = response.get("failures") or []
            reasons = "; ".join(f"{f.get('reason', 'unknown')} {f.get('detail', '')}".strip() for f in failures)
            raise CloudTrialError("launch", reasons or "RunTask started no task")
        LOGGER.debug("Launched task %s for %s", record.arn, attempt.root)
        return record

    def _parameter(self, attempt: _Trial) -> str | None:
        prefix = self._config.auth_parameter_prefix
        return f"{prefix}/{attempt.token}" if prefix is not None else None

    def _stage_auth(self, attempt: _Trial, parameter: str, auth: Callable[[], bytes] | None) -> None:
        # The durable marker covers the interval between RunTask and launch.json. Recovery reuses the
        # exact RunTask inputs without exporting again, even if the first worker consumed the snapshot.
        if _exists(self._s3, attempt.bucket, attempt.auth_ready):
            return
        if auth is None:
            raise CloudTrialError("launch", "this cloud config requires a suite auth exporter")
        try:
            with _aws_errors():
                cloud_auth.stage(parameter, self._config.region, auth)
                self._s3.put_object(Bucket=attempt.bucket, Key=attempt.auth_ready, Body=b"")
        except (EvalsError, CloudTrialError) as error:
            self._discard_auth(attempt)
            raise CloudTrialError("launch", str(error)) from None

    def _discard_auth(self, attempt: _Trial) -> None:
        if parameter := self._parameter(attempt):
            try:
                cloud_auth.discard(parameter, self._config.region)
            except EvalsError:
                LOGGER.warning(
                    "Could not delete the cloud auth parameter for %s; expiration remains active", attempt.root
                )

    def _save(self, attempt: _Trial, record: _Launch) -> None:
        with _aws_errors():
            self._s3.put_object(Bucket=attempt.bucket, Key=attempt.launch, Body=_encode(asdict(record)))

    def _save_stop(self, attempt: _Trial, record: _Launch) -> None:
        self._discard_auth(attempt)
        self._save(attempt, record)

    async def _wait(self, attempt: _Trial, record: _Launch) -> _Launch:
        try:
            with anyio.move_on_after(record.launched + self._config.max_task_seconds - time.time()):
                stopped = self._stopped(record, await self._watch(record))
                await anyio.to_thread.run_sync(self._save_stop, attempt, stopped)
                return stopped
        except anyio.get_cancelled_exc_class():
            with anyio.CancelScope(shield=True):
                await self._stop(attempt, record, "paired-evals cancelled this trial")
            raise
        LOGGER.info("Stopping task %s of %s: it ran longer than max_task_seconds", record.arn, attempt.root)
        with anyio.CancelScope(shield=True):
            stopped = await self._stop(attempt, record, "the task ran longer than max_task_seconds")
        if stopped is not None and stopped.exit_code == 0:
            return stopped
        raise CloudTrialError(
            "task",
            "the task ran longer than max_task_seconds and was stopped",
            task_arn=record.arn,
            exit_code=stopped.exit_code if stopped else None,
        )

    async def _stop(self, attempt: _Trial, record: _Launch, reason: str) -> _Launch | None:
        """Stop the task and record its exit, or halt admission when ECS does not confirm the stop."""
        stop = functools.partial(self._ecs.stop_task, cluster=self._config.cluster, task=record.arn, reason=reason)
        try:
            await anyio.to_thread.run_sync(stop)
        except (BotoCoreError, ClientError) as error:
            LOGGER.warning("StopTask failed for task %s: %s", record.arn, type(error).__name__)
        await anyio.to_thread.run_sync(self._discard_auth, attempt)
        with anyio.move_on_after(_STOP_WAIT_SECONDS):
            stopped = self._stopped(record, await self._watch(record, wait_for_task_stop=True))
            try:
                await anyio.to_thread.run_sync(self._save, attempt, stopped)
            except CloudTrialError as error:
                LOGGER.warning("Could not record the stop of task %s: %s", record.arn, error.detail)
            LOGGER.info("Stopped task %s of %s with exit code %s", record.arn, attempt.root, stopped.exit_code)
            return stopped
        self._halted = f"admission halted: ECS did not confirm that task {record.arn} stopped"
        LOGGER.warning("Halted admission: ECS did not confirm that task %s of %s stopped", record.arn, attempt.root)
        return None

    def _worker_container(self, task: dict) -> dict:
        return next((item for item in task.get("containers", []) if item.get("name") == self._config.container), {})

    def _stopped(self, record: _Launch, task: dict) -> _Launch:
        details = self._worker_container(task)
        reason = f"stop code {task.get('stopCode')}: {task.get('stoppedReason', '')} {details.get('reason', '')}"
        return replace(record, stopped=True, exit_code=details.get("exitCode"), reason=reason.strip())

    async def _watch(self, record: _Launch, *, wait_for_task_stop: bool = False) -> dict:
        """Wait until the shared poller sees an eligible exit or the task is gone."""
        assert record.arn is not None
        entry = (record.launched, anyio.Event(), [], wait_for_task_stop)
        self._waiting[record.arn] = entry
        if not self._polling:
            self._polling = True
            # The poller outlives any one trial's cancellation, so it runs as its own task.
            asyncio.get_running_loop().create_task(self._poll())
        try:
            await entry[1].wait()
            return entry[2][0]
        finally:
            if self._waiting.get(record.arn) is entry:
                del self._waiting[record.arn]

    async def _poll(self) -> None:
        # One loop serves every waiting trial, so status checks cost one DescribeTasks call per 100 tasks.
        failures = 0
        try:
            while self._waiting:
                await anyio.sleep(self._config.poll_seconds)
                waiting = dict(self._waiting)
                arns = list(waiting)
                for offset in range(0, len(arns), _DESCRIBE_LIMIT):
                    chunk = arns[offset : offset + _DESCRIBE_LIMIT]
                    try:
                        finished, missing = await anyio.to_thread.run_sync(self._describe, chunk)
                    except CloudTrialError as error:
                        failures += 1
                        if failures == 1:
                            LOGGER.warning("DescribeTasks failed, still waiting: %s", error.detail)
                        continue
                    if failures:
                        LOGGER.info("DescribeTasks recovered after %d failed calls", failures)
                        failures = 0
                    for arn in chunk:
                        launched, event, outcome, wait_for_task_stop = waiting[arn]
                        if arn in finished:
                            task = finished[arn]
                            if wait_for_task_stop and task.get("lastStatus") != "STOPPED":
                                continue
                            outcome.append(task)
                        elif arn in missing and time.time() - launched > _CONSISTENCY_SECONDS:
                            outcome.append({"stoppedReason": "ECS no longer reports this task"})
                        else:
                            continue
                        event.set()
        finally:
            self._polling = False

    def _describe(self, arns: list[str]) -> tuple[dict[str, dict], set[str]]:
        with _aws_errors():
            response = self._ecs.describe_tasks(cluster=self._config.cluster, tasks=arns)
        finished = {}
        for task in response.get("tasks", []):
            status = task.get("lastStatus")
            if status == "DEPROVISIONING":
                worker = self._worker_container(task)
                if worker.get("lastStatus") != "STOPPED" or worker.get("exitCode") != 0:
                    continue
            elif status != "STOPPED":
                continue
            finished[task["taskArn"]] = task
        # Only MISSING says that ECS does not know the task. Any other failure leaves its status unknown.
        failures = response.get("failures", [])
        return finished, {failure.get("arn", "") for failure in failures if failure.get("reason") == "MISSING"}

    def _fetch(self, trial: _Trial, directory: Path) -> dict[str, object]:
        with _aws_errors():
            try:
                document = _read(self._s3, trial.bucket, trial.result)
                if document is None:
                    refusal = _read(self._s3, trial.bucket, trial.refusal)
                    if refusal is not None:
                        failure, artifacts = _parse_refusal(refusal)
                        self._collect(trial, artifacts, directory)
                        raise failure
                    raise CloudTrialError("result", "the trial stopped without writing result.json")
                result, artifacts = _parse_result(document)
                self._collect(trial, artifacts, directory)
            except (ValueError, OSError) as error:
                raise CloudTrialError("result", str(error)) from error
        return result

    def _collect(self, trial: _Trial, artifacts: list[_Artifact], directory: Path) -> None:
        directory.mkdir(parents=True, exist_ok=True)
        # Files appear in the directory only after every artifact downloaded and matched its manifest entry.
        staging = Path(tempfile.mkdtemp(prefix=".incoming-", dir=directory))
        try:
            for artifact in artifacts:
                self._download(trial, artifact, staging)
            for artifact in artifacts:
                target = directory.joinpath(*artifact.path.split("/"))
                target.parent.mkdir(parents=True, exist_ok=True)
                staging.joinpath(*artifact.path.split("/")).replace(target)
        finally:
            shutil.rmtree(staging)

    def _download(self, trial: _Trial, artifact: _Artifact, staging: Path) -> None:
        target = staging.joinpath(*artifact.path.split("/"))
        target.parent.mkdir(parents=True, exist_ok=True)
        digest = hashlib.sha256()
        size = 0
        response = self._s3.get_object(Bucket=trial.bucket, Key=trial.artifact(artifact.path))
        # Exclusive creation refuses two manifest paths that name one file, such as on a case-insensitive file system.
        with contextlib.closing(response["Body"]) as body, target.open("xb") as handle:
            for chunk in body.iter_chunks(_CHUNK_BYTES):
                size += len(chunk)
                if size > artifact.size:
                    raise ValueError(f"artifact {artifact.path} is larger than its manifest entry")
                digest.update(chunk)
                handle.write(chunk)
        if size != artifact.size or digest.hexdigest() != artifact.sha256:
            raise ValueError(f"artifact {artifact.path} does not match its manifest entry")


def work(bucket: str, key: str, execute: Execute) -> None:
    """Execute one trial inside its task and store the result and artifacts in S3.

    The worker reads and checks the request, then claims the attempt before it executes, so a second task for the
    same attempt exits without executing.
    It writes `result.json` only after every artifact upload, so a failure leaves no result. A `Throttled` or
    `TrialFailure` from `execute` uploads the files that exist by then and writes `refusal.json` instead.

    Args:
        bucket: The bucket from the container command.
        key: The `request.json` key from the container command.
        execute: The trusted function of the image. It receives the request and an empty directory for artifact
            files, and returns a JSON object.

    Raises:
        ValueError: When the key, request, result, or an artifact is invalid.
        CloudTrialError: When another worker claimed the trial or an S3 call failed. Any raised error must end the
            process with a nonzero exit code.
    """
    if not key.endswith("/request.json"):
        raise ValueError("key must name a request.json object")
    trial = _Trial(bucket, key.removesuffix("request.json"))
    s3 = boto3.client("s3", config=_CLIENT)
    with _aws_errors():
        document = _read(s3, bucket, key)
        request = json.loads(document) if document is not None else None
        if not isinstance(request, dict):
            raise ValueError("request.json must hold a JSON object")
        managed = request.pop(cloud_auth.AUTH_REQUEST, False)
        parameter = os.environ.get(cloud_auth.AUTH_ENV)
        prefix, _, token = (parameter or "").rpartition("/")
        if managed is not (parameter is not None):
            raise ValueError("cloud auth handoff does not match this attempt")
        if parameter is not None and (token != trial.token or not cloud_auth.valid_prefix(prefix)):
            raise ValueError("cloud auth handoff does not match this attempt")
        # An SDK retry of a claim that S3 already stored also fails the condition, so the claim holds a fresh nonce.
        if not _put_once(s3, bucket, trial.claim, secrets.token_hex(16).encode()):
            raise CloudTrialError("claimed", "another worker already claimed this attempt")
        with cloud_auth.claimed_snapshot(parameter), tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            outcome: dict[str, object]
            try:
                result = execute(request, root)
                if not isinstance(result, dict):
                    raise ValueError("execute must return a dict")
                name = trial.result
                outcome = {"result": result}
            except Throttled as error:
                name = trial.refusal
                outcome = error.refusal()
            except TrialFailure as error:
                name = trial.refusal
                outcome = {"kind": "worker_failure", "stage": error.kind}
            _encode(outcome)
            artifacts = [_upload(s3, trial, root, path) for path in _artifact_files(root)]
        s3.put_object(Bucket=bucket, Key=name, Body=_encode(outcome | {"artifacts": artifacts}))


def _parse_refusal(document: bytes) -> tuple[Throttled | TrialFailure, list[_Artifact]]:
    try:
        data = json.loads(document)
        if isinstance(data, dict):
            # A worker image built before 2026-12-24 kept no files of a refused attempt and lists none.
            artifacts = _parse_artifacts(data.pop("artifacts", []))
            if set(data) == {"kind", "retry_after_s"} and data["kind"] in ("quota", "throttled"):
                return Throttled(data["retry_after_s"], quota=data["kind"] == "quota"), artifacts
            if set(data) == {"kind", "stage"} and data["kind"] == "worker_failure" and isinstance(data["stage"], str):
                return TrialFailure(data["stage"], "worker reported an unmeasured stage"), artifacts
    except (ValueError, OverflowError):
        pass
    raise CloudTrialError("result", "refusal.json is invalid")


def _put_once(s3: BaseClient, bucket: str, key: str, body: bytes) -> bool:
    """Create the object, or confirm that it already holds `body`. Return False when it holds other bytes."""
    try:
        s3.put_object(Bucket=bucket, Key=key, Body=body, IfNoneMatch="*")
    except ClientError as error:
        if error.response.get("Error", {}).get("Code") != "PreconditionFailed":
            raise
        return _read(s3, bucket, key) == body
    return True


def _artifact_files(root: Path) -> list[Path]:
    files: list[Path] = []
    for path in sorted(root.rglob("*")):
        if path.is_symlink() or not (path.is_dir() or path.is_file()):
            raise ValueError(f"artifact {path.relative_to(root).as_posix()} is not a regular file or directory")
        if path.is_file():
            files.append(path)
    if len(files) > MAX_ARTIFACT_FILES:
        raise ValueError(f"a trial uploads at most {MAX_ARTIFACT_FILES} artifact files")
    if sum(path.stat().st_size for path in files) > MAX_ARTIFACT_BYTES:
        raise ValueError(f"a trial uploads at most {MAX_ARTIFACT_BYTES} artifact bytes")
    return files


def _upload(s3: BaseClient, trial: _Trial, root: Path, path: Path) -> dict[str, object]:
    relative = _relative(path.relative_to(root).as_posix())
    with path.open("rb") as handle:
        digest = hashlib.file_digest(handle, "sha256").hexdigest()
        size = handle.tell()
        handle.seek(0)
        s3.put_object(Bucket=trial.bucket, Key=trial.artifact(relative), Body=handle)
    return {"path": relative, "size": size, "sha256": digest}


def _parse_result(document: bytes) -> tuple[dict[str, object], list[_Artifact]]:
    manifest = json.loads(document)
    if not isinstance(manifest, dict) or not isinstance(manifest.get("result"), dict):
        raise ValueError("result.json must hold a result object")
    return manifest["result"], _parse_artifacts(manifest.get("artifacts"))


def _parse_artifacts(entries: object) -> list[_Artifact]:
    if not isinstance(entries, list) or len(entries) > MAX_ARTIFACT_FILES:
        raise ValueError(f"a manifest must list at most {MAX_ARTIFACT_FILES} artifacts")
    artifacts: list[_Artifact] = []
    for entry in entries:
        if not isinstance(entry, dict):
            raise ValueError("an artifact entry must be an object")
        path, size, digest = _relative(entry.get("path")), entry.get("size"), entry.get("sha256")
        if isinstance(size, bool) or not isinstance(size, int) or size < 0:
            raise ValueError(f"artifact {path} has an invalid size")
        if not isinstance(digest, str) or not _SHA256.fullmatch(digest):
            raise ValueError(f"artifact {path} has an invalid sha256")
        artifacts.append(_Artifact(path, size, digest))
    if len({artifact.path for artifact in artifacts}) != len(artifacts):
        raise ValueError("a manifest lists an artifact twice")
    if sum(artifact.size for artifact in artifacts) > MAX_ARTIFACT_BYTES:
        raise ValueError(f"artifacts exceed {MAX_ARTIFACT_BYTES} bytes")
    return artifacts


def _relative(value: object) -> str:
    # Reject every segment that could leave the directory on any platform: '..', absolute paths, drives, and
    # backslash separators.
    if not isinstance(value, str) or any(
        part in ("", ".", "..") or any(character in part for character in "\\:\0") for part in value.split("/")
    ):
        raise ValueError(f"unsafe artifact path {value!r}")
    return value


def _encode(document: dict[str, object]) -> bytes:
    data = json.dumps(document, allow_nan=False, sort_keys=True).encode()
    if len(data) > MAX_DOCUMENT_BYTES:
        raise ValueError(f"a request or result document holds at most {MAX_DOCUMENT_BYTES} bytes")
    return data


def _read(s3: BaseClient, bucket: str, key: str) -> bytes | None:
    try:
        response = s3.get_object(Bucket=bucket, Key=key)
    except ClientError as error:
        if error.response.get("Error", {}).get("Code") == "NoSuchKey":
            return None
        raise
    with contextlib.closing(response["Body"]) as body:
        data = body.read(MAX_DOCUMENT_BYTES + 1)
    if len(data) > MAX_DOCUMENT_BYTES:
        raise ValueError(f"{key} exceeds {MAX_DOCUMENT_BYTES} bytes")
    return data


def _exists(s3: BaseClient, bucket: str, key: str) -> bool:
    try:
        s3.head_object(Bucket=bucket, Key=key)
    except ClientError as error:
        if error.response.get("ResponseMetadata", {}).get("HTTPStatusCode") == 404:
            return False
        raise
    return True


@contextlib.contextmanager
def _aws_errors() -> Generator[None]:
    try:
        yield
    except ClientError as error:
        code = error.response.get("Error", {}).get("Code", "unknown")
        raise CloudTrialError("aws", f"{error.operation_name} failed with {code}") from error
    except BotoCoreError as error:
        raise CloudTrialError("aws", f"AWS request failed: {type(error).__name__}") from error
