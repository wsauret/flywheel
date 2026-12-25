"""Behavior of the ECS Fargate and S3 transport against an offline AWS boundary.

Requests go through botocore's real serialization, signing, and retry handling, and responses go through its real
parsers. A `before-send` hook answers them from in-memory S3 and ECS state, so no request leaves the process. The fake
ECS runs the container command from the RunTask override, which calls `work`, so each trial round-trips through S3.
"""

import asyncio
import hashlib
import io
import json
import logging
import os
import threading
import time
from collections.abc import Callable, Iterator
from dataclasses import replace
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import unquote, urlsplit

import anyio
import boto3
import pytest
from botocore.awsrequest import AWSPreparedRequest, AWSResponse

from paired_evals import Throttled, TrialFailure
from paired_evals.fargate import CloudConfig, CloudTrialError, Fargate, work

BUCKET = "evals-private"
CONFIG = CloudConfig(
    region="us-west-2",
    cluster="evals",
    task_definition="evals-worker:7",
    container="worker",
    subnets=("subnet-a", "subnet-b"),
    security_groups=("sg-1",),
    assign_public_ip=True,
    bucket=BUCKET,
    prefix="paired/runs",
    max_tasks=4,
    poll_seconds=0.01,
)
SECRET = "payload-marker-7f3a"
AUTH_MARKER = b"synthetic-auth-1d93c"
AUTH_SECRET = b'{"credential":"' + AUTH_MARKER + b'"}'
AUTH_PREFIX = "/bench/attempt-auth"
ATTEMPT = "paired/runs/run-1/a1b2/1/"
STOPPED_WORKER = {"name": CONFIG.container, "lastStatus": "STOPPED", "exitCode": 0}
DEPROVISIONING = {"lastStatus": "DEPROVISIONING", "containers": [STOPPED_WORKER]}
Execute = Callable[[dict[str, object], Path], dict[str, object]]


class _Raw(io.BytesIO):
    def stream(self, **_: object) -> Iterator[bytes]:
        yield self.getvalue()


def _respond(request: AWSPreparedRequest, status: int, body: bytes = b"", **headers: str) -> AWSResponse:
    return AWSResponse(request.url, status, headers, _Raw(body))


def _s3_error(request: AWSPreparedRequest, status: int, code: str) -> AWSResponse:
    return _respond(request, status, f"<Error><Code>{code}</Code><Message>m</Message></Error>".encode())


def _payload(request: AWSPreparedRequest) -> bytes:
    body = request.body
    data = body.read() if hasattr(body, "read") else (body or b"")
    if "aws-chunked" not in str(request.headers.get("Content-Encoding", b"")):
        return data
    decoded = b""
    while True:
        size_line, data = data.split(b"\r\n", 1)
        size = int(size_line.split(b";")[0], 16)
        if size == 0:
            return decoded
        decoded, data = decoded + data[:size], data[size + 2 :]


class FakeAws:
    """In-memory S3 and ECS state shared by the controller and the worker clients."""

    def __init__(self) -> None:
        """Start empty, with the real worker as the container."""
        self.objects: dict[str, bytes] = {}
        self.tasks: dict[str, dict] = {}
        self.calls: list[tuple[str, dict[str, object], bytes]] = []
        self.parameters: dict[str, str] = {}
        self.parameter_calls: list[tuple[str, dict]] = []
        self.parameter_error: str | None = None
        self.stops: list[str] = []
        self.launch_failures: list[dict[str, str]] = []
        self.run_task_error = False
        # Answers for the next DescribeTasks calls: "error" fails the call, any other value is the failure reason
        # that ECS reports for every task.
        self.describe_glitches: list[str] = []
        # Override successive reports for tasks whose worker has exited, before reporting the actual task stop.
        self.describe_stopped_as: list[dict] = []
        self.reads: list[str] = []
        self.fail_first_put: str | None = None
        self.hold_launch = threading.Event()
        self.hold_launch.set()
        self.stopped = threading.Event()
        self.threads: list[threading.Thread] = []
        self.peak = 0
        self.execute: Execute = lambda request, directory: {"answer": request["case"]}
        self.container: Callable[[list[str]], int | None] = self.run_worker
        self._lock = threading.Lock()
        self._container_lock = threading.Lock()

    def run_worker(self, command: list[str]) -> int:
        """Run the container command like the image entry point: a raised error is exit code 1."""
        _, bucket, key = command
        try:
            work(bucket, key, self.execute)
        except Exception:  # noqa: BLE001 - a raised worker error is a nonzero container exit
            return 1
        return 0

    def operations(self, name: str) -> list[dict[str, object]]:
        """Return the parameters of every recorded ECS call of one operation."""
        return [params for operation, params, _ in self.calls if operation == name]

    def s3(self, request: AWSPreparedRequest, **_: object) -> AWSResponse:
        """Answer one S3 request, honoring `If-None-Match: *` like S3 conditional writes."""
        url = urlsplit(request.url)
        assert url.hostname == f"{BUCKET}.s3.us-west-2.amazonaws.com"
        key = unquote(url.path.lstrip("/"))
        with self._lock:
            if request.method == "PUT":
                if request.headers.get("If-None-Match") == b"*" and key in self.objects:
                    return _s3_error(request, 412, "PreconditionFailed")
                self.objects[key] = _payload(request)
                if self.fail_first_put and key.endswith(self.fail_first_put):
                    self.fail_first_put = None
                    return _s3_error(request, 500, "InternalError")
                return _respond(request, 200, ETag='"e"')
            if request.method == "GET":
                self.reads.append(key)
            if key not in self.objects:
                return _s3_error(request, 404, "NoSuchKey") if request.method == "GET" else _respond(request, 404)
            data = self.objects[key]
            body = data if request.method == "GET" else b""
            return _respond(request, 200, body, **{"Content-Length": str(len(data)), "ETag": '"e"'})

    def ecs(self, request: AWSPreparedRequest, **_: object) -> AWSResponse:
        """Answer one ECS JSON request and record its parameters and raw body."""
        operation = request.headers["X-Amz-Target"].decode().rsplit(".", 1)[1]
        raw = _payload(request)
        params = json.loads(raw)
        with self._lock:
            self.calls.append((operation, params, raw))
        result = getattr(self, f"_{operation}")(params)
        headers = {"Content-Type": "application/x-amz-json-1.1"}
        if result is None:
            return _respond(request, 400, b'{"__type": "ClientException", "message": "m"}', **headers)
        return _respond(request, 200, json.dumps(result).encode(), **headers)

    def ssm(self, request: AWSPreparedRequest, **_: object) -> AWSResponse:
        """Answer Parameter Store requests through botocore, without contacting AWS."""
        assert urlsplit(request.url).hostname == "ssm.us-west-2.amazonaws.com"
        operation = request.headers["X-Amz-Target"].decode().rsplit(".", 1)[1]
        params = json.loads(_payload(request))
        name = params["Name"]
        headers = {"Content-Type": "application/x-amz-json-1.1"}
        with self._lock:
            self.parameter_calls.append((operation, params))
            result = {}
            error = None
            if self.parameter_error == operation:
                error = "AccessDeniedException"
            elif operation == "PutParameter":
                if name in self.parameters and not params.get("Overwrite"):
                    error = "ParameterAlreadyExists"
                else:
                    self.parameters[name] = params["Value"]
                    result = {"Version": 1, "Tier": "Advanced"}
            elif name not in self.parameters:
                error = "ParameterNotFound"
            elif operation == "GetParameter":
                assert params["WithDecryption"] is True
                result = {"Parameter": {"Name": name, "Type": "SecureString", "Value": self.parameters[name]}}
            else:
                assert operation == "DeleteParameter"
                del self.parameters[name]
        if error is not None:
            body = json.dumps({"__type": error, "message": AUTH_SECRET.decode()}).encode()
            return _respond(request, 400, body, **headers)
        return _respond(request, 200, json.dumps(result).encode(), **headers)

    def _RunTask(self, params: dict) -> dict | None:  # noqa: N802 - named after the ECS operation
        self.hold_launch.wait(5)
        if self.run_task_error:
            return None
        if self.launch_failures:
            return {"tasks": [], "failures": self.launch_failures}
        with self._lock:
            # Like ECS, a repeated client token names the task that the first call started.
            known = next((t for t in self.tasks.values() if t["clientToken"] == params["clientToken"]), None)
            if known is not None:
                return {"tasks": [{"taskArn": known["taskArn"]}], "failures": []}
            arn = f"arn:aws:ecs:us-west-2:123456789012:task/evals/{len(self.tasks)}"
            task = {"taskArn": arn, "lastStatus": "RUNNING", "desiredStatus": "RUNNING"}
            self.tasks[arn] = task | {"clientToken": params["clientToken"], "containers": [{"name": CONFIG.container}]}
            self.peak = max(self.peak, sum(t["lastStatus"] != "STOPPED" for t in self.tasks.values()))
        override = params["overrides"]["containerOverrides"][0]
        thread = threading.Thread(target=self._run, args=(arn, override), daemon=True)
        self.threads.append(thread)
        thread.start()
        return {"tasks": [task], "failures": []}

    def _run(self, arn: str, override: dict) -> None:
        with self._container_lock, pytest.MonkeyPatch.context() as environment:
            for item in override["environment"]:
                environment.setenv(item["name"], item["value"])
            exit_code = self.container(override["command"])
        with self._lock:
            task = self.tasks[arn]
            task.update(lastStatus="STOPPED", desiredStatus="STOPPED")
            task.setdefault("stopCode", "EssentialContainerExited" if exit_code is not None else "TaskFailedToStart")
            if exit_code is not None:
                task["containers"][0]["exitCode"] = exit_code

    def _DescribeTasks(self, params: dict) -> dict | None:  # noqa: N802 - named after the ECS operation
        with self._lock:
            glitch = self.describe_glitches.pop(0) if self.describe_glitches else None
            tasks = [json.loads(json.dumps(self.tasks[arn])) for arn in params["tasks"] if arn in self.tasks]
            if glitch is None:
                for task in tasks:
                    if task["lastStatus"] == "STOPPED" and self.describe_stopped_as:
                        task.update(self.describe_stopped_as.pop(0))
        if glitch == "error":
            return None
        if glitch is not None:
            return {"tasks": [], "failures": [{"arn": arn, "reason": glitch} for arn in params["tasks"]]}
        missing = [{"arn": arn, "reason": "MISSING"} for arn in params["tasks"] if arn not in self.tasks]
        return {"tasks": tasks, "failures": missing}

    def _StopTask(self, params: dict) -> dict | None:  # noqa: N802 - named after the ECS operation
        with self._lock:
            if params["task"] not in self.tasks:
                return None
            # Like ECS, the task reaches STOPPED only once its container exits.
            self.tasks[params["task"]].update(desiredStatus="STOPPED", stopCode="UserInitiated")
            self.stops.append(params["task"])
        self.stopped.set()
        return {"task": {"taskArn": params["task"]}}


@pytest.fixture
def aws(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> FakeAws:
    """Route every boto3 default-session client to one in-memory AWS with fake credentials."""
    for name in (
        "AWS_PROFILE",
        "AWS_DEFAULT_PROFILE",
        "AWS_ENDPOINT_URL",
        "AWS_ENDPOINT_URL_S3",
        "AWS_ENDPOINT_URL_ECS",
        "AWS_ENDPOINT_URL_SSM",
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("AWS_CONFIG_FILE", str(tmp_path / "missing-config"))
    monkeypatch.setenv("AWS_SHARED_CREDENTIALS_FILE", str(tmp_path / "missing-credentials"))
    monkeypatch.setattr(boto3, "DEFAULT_SESSION", None)
    boto3.setup_default_session(aws_access_key_id="test", aws_secret_access_key="test", region_name="us-west-2")
    fake = FakeAws()
    session = boto3.DEFAULT_SESSION
    assert session is not None
    session.events.register("before-send.s3", fake.s3)
    session.events.register("before-send.ecs", fake.ecs)
    session.events.register("before-send.ssm", fake.ssm)
    return fake


async def _until(condition: Callable[[], object]) -> None:
    deadline = time.monotonic() + 5
    while not condition():
        assert time.monotonic() < deadline, "condition not reached"
        await asyncio.sleep(0.005)


def _files(directory: Path) -> dict[str, bytes]:
    return {p.relative_to(directory).as_posix(): p.read_bytes() for p in directory.rglob("*") if p.is_file()}


def _writes_artifacts(request: dict[str, object], directory: Path) -> dict[str, object]:
    (directory / "logs").mkdir()
    (directory / "logs" / "trace.txt").write_text(f"case {request['case']}")
    (directory / "answer.json").write_text("{}")
    return {"answer": request["case"], "cost": 0.25}


def test_trial_round_trips_through_one_task_without_payload_in_ecs(aws: FakeAws, tmp_path: Path) -> None:
    """One trial launches one pinned task whose command names only S3, and returns the result with its files."""
    aws.execute = _writes_artifacts
    directory = tmp_path / "trial"

    result = asyncio.run(Fargate(CONFIG).run("run-1", "a1b2", {"case": "c1", "secret": SECRET}, directory))

    assert result == {"answer": "c1", "cost": 0.25}
    assert _files(directory) == {"logs/trace.txt": b"case c1", "answer.json": b"{}"}
    (launch,) = aws.operations("RunTask")
    key = f"{ATTEMPT}request.json"
    assert {k: v for k, v in launch.items() if k != "clientToken"} == {
        "cluster": "evals",
        "taskDefinition": "evals-worker:7",
        "count": 1,
        "launchType": "FARGATE",
        "networkConfiguration": {
            "awsvpcConfiguration": {
                "subnets": ["subnet-a", "subnet-b"],
                "securityGroups": ["sg-1"],
                "assignPublicIp": "ENABLED",
            }
        },
        "overrides": {
            "containerOverrides": [
                {
                    "name": "worker",
                    "command": ["worker", BUCKET, key],
                    "environment": [{"name": "AWS_DEFAULT_REGION", "value": "us-west-2"}],
                }
            ]
        },
    }
    assert launch["clientToken"], "every RunTask call of an attempt must name one idempotency token"
    assert all(SECRET.encode() not in raw for _, _, raw in aws.calls)
    assert json.loads(aws.objects[key]) == {"case": "c1", "secret": SECRET}


@pytest.mark.parametrize("deprovisioning", [False, True], ids=["task-stopped", "task-deprovisioning"])
def test_rerun_reuses_stored_result_without_launching(aws: FakeAws, tmp_path: Path, deprovisioning: bool) -> None:
    """A later controller recovers the stored result and files instead of paying again, for the same request only."""
    aws.execute = _writes_artifacts
    terminal = {"lastStatus": "STOPPED"}
    if deprovisioning:
        sidecar = {"name": "sidecar", "lastStatus": "STOPPED", "exitCode": 1}
        aws.describe_stopped_as = [DEPROVISIONING | {"containers": [sidecar, STOPPED_WORKER]}, terminal]
    first = asyncio.run(Fargate(CONFIG).run("run-1", "a1b2", {"case": "c1"}, tmp_path / "first"))
    described = aws.operations("DescribeTasks")

    again = asyncio.run(Fargate(CONFIG).run("run-1", "a1b2", {"case": "c1"}, tmp_path / "again"))
    with pytest.raises(ValueError, match="different request"):
        asyncio.run(Fargate(CONFIG).run("run-1", "a1b2", {"case": "changed"}, tmp_path / "changed"))

    assert again == first == {"answer": "c1", "cost": 0.25}
    assert (
        _files(tmp_path / "again")
        == _files(tmp_path / "first")
        == {
            "logs/trace.txt": b"case c1",
            "answer.json": b"{}",
        }
    )
    assert len(aws.operations("RunTask")) == 1 and not aws.stops
    assert aws.operations("DescribeTasks") == described
    assert aws.describe_stopped_as == ([terminal] if deprovisioning else []), "observed an unnecessary task stop"


@pytest.mark.parametrize(
    "report",
    [
        pytest.param(DEPROVISIONING | {"containers": []}, id="missing-containers"),
        pytest.param(
            DEPROVISIONING | {"containers": [{"name": CONFIG.container, "exitCode": 0}]}, id="missing-worker-status"
        ),
        pytest.param(
            DEPROVISIONING | {"containers": [{"name": CONFIG.container, "lastStatus": "STOPPED"}]}, id="missing-exit"
        ),
        pytest.param(DEPROVISIONING | {"containers": [STOPPED_WORKER | {"name": "sidecar"}]}, id="wrong-container"),
        pytest.param(DEPROVISIONING | {"lastStatus": "RUNNING"}, id="task-running"),
        pytest.param(DEPROVISIONING | {"lastStatus": "STOPPING"}, id="task-stopping"),
        pytest.param(
            DEPROVISIONING | {"containers": [STOPPED_WORKER | {"lastStatus": "RUNNING"}]}, id="worker-running"
        ),
    ],
)
def test_trial_waits_for_task_stop_without_early_exit_evidence(aws: FakeAws, tmp_path: Path, report: dict) -> None:
    """A premature or incomplete ECS report cannot release an already published result."""
    aws.describe_stopped_as = [report, {"lastStatus": "STOPPED"}]

    assert asyncio.run(Fargate(CONFIG).run("run-1", "a1b2", {"case": "c1"}, tmp_path)) == {"answer": "c1"}
    assert not aws.describe_stopped_as, "the task stop was not observed"


@pytest.mark.parametrize("lost_record", [False, True])
def test_rerun_attaches_to_task_that_is_still_active(aws: FakeAws, tmp_path: Path, lost_record: bool) -> None:
    """A resumed controller waits for the running task, also when the launch record was lost after RunTask."""
    release = threading.Event()

    def slow(request: dict[str, object], directory: Path) -> dict[str, object]:
        release.wait(5)
        return {"answer": request["case"]}

    aws.execute = slow
    record = f"{ATTEMPT}launch.json"

    async def scenario() -> list[dict[str, object]]:
        earlier = asyncio.create_task(Fargate(CONFIG).run("run-1", "a1b2", {"case": "c1"}, tmp_path / "earlier"))
        await _until(lambda: record in aws.objects)
        if lost_record:
            del aws.objects[record]
        resumed = asyncio.create_task(Fargate(CONFIG).run("run-1", "a1b2", {"case": "c1"}, tmp_path / "resumed"))
        await _until(lambda: len(aws.operations("RunTask")) == 2 if lost_record else aws.reads.count(record) == 2)
        release.set()
        return list(await asyncio.gather(earlier, resumed))

    assert asyncio.run(scenario()) == [{"answer": "c1"}, {"answer": "c1"}]
    assert len(aws.tasks) == 1


def test_auth_is_consumed_once_without_leaking_on_lost_launch_record(
    aws: FakeAws, tmp_path: Path, caplog: pytest.LogCaptureFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Recover an already claimed worker even when its launch record is missing."""
    caplog.set_level(logging.DEBUG, "botocore")
    monkeypatch.setenv("FLYWHEEL_AUTH_SNAPSHOT", "legacy-snapshot")
    config = replace(CONFIG, auth_parameter_prefix=AUTH_PREFIX)
    exported = []
    executing = threading.Event()
    release = threading.Event()
    record = f"{ATTEMPT}launch.json"

    def export() -> bytes:
        exported.append("snapshot")
        return AUTH_SECRET

    def execute(request: dict[str, object], _directory: Path) -> dict[str, object]:
        from paired_evals.cloud_auth import worker_snapshot

        assert not aws.parameters and f"{ATTEMPT}claim.json" in aws.objects
        assert worker_snapshot() == AUTH_SECRET
        assert AUTH_SECRET.decode() not in os.environ.values()
        executing.set()
        release.wait(5)
        return {"answer": request["case"]}

    aws.execute = execute

    async def scenario() -> None:
        async def run(directory: str) -> dict[str, object]:
            return await Fargate(config).run("run-1", "a1b2", {"case": "c1"}, tmp_path / directory, auth=export)

        first = asyncio.create_task(run("first"))
        await _until(lambda: record in aws.objects and executing.is_set())
        del aws.objects[record]
        resumed = asyncio.create_task(run("resume"))
        await _until(lambda: len(aws.operations("RunTask")) == 2)
        release.set()
        assert await first == await resumed == {"answer": "c1"}
        assert await run("recover") == {"answer": "c1"}

    started_at = time.time()
    asyncio.run(scenario())
    assert exported == ["snapshot"] and len(aws.tasks) == 1
    assert aws.operations("RunTask")[0] == aws.operations("RunTask")[1]
    [(operation, put), (get, read), *_] = aws.parameter_calls
    assert (operation, get) == ("PutParameter", "GetParameter")
    assert put["Name"] == read["Name"] == f"{AUTH_PREFIX}/{aws.operations('RunTask')[0]['clientToken']}"
    assert (put["Type"], put["Tier"], put["Overwrite"]) == ("SecureString", "Advanced", False)
    [policy] = json.loads(put["Policies"])
    assert policy["Type"] == "Expiration"
    expires = datetime.fromisoformat(policy["Attributes"]["Timestamp"]).astimezone(UTC).timestamp()
    assert 895 <= expires - started_at <= 905
    assert AUTH_MARKER not in b"".join(aws.objects.values())
    assert AUTH_MARKER not in b"".join(raw for _, _, raw in aws.calls)
    assert AUTH_MARKER.decode() not in caplog.text


@pytest.mark.parametrize(
    "operation", ["export", "PutParameter", "RunTask", "GetParameter", "DeleteParameter", "expiry"]
)
def test_auth_failure_never_runs_a_subject_or_leaks_the_snapshot(
    aws: FakeAws, tmp_path: Path, caplog: pytest.LogCaptureFixture, monkeypatch: pytest.MonkeyPatch, operation: str
) -> None:
    """Unusable handoffs fail closed even if the worker image still carries a legacy snapshot."""
    caplog.set_level(logging.DEBUG, "botocore")
    monkeypatch.setenv("FLYWHEEL_AUTH_SNAPSHOT", "legacy-snapshot")
    if operation == "RunTask":
        aws.run_task_error = True
    elif operation == "expiry":

        def expired(command: list[str]) -> int:
            name, value = next(iter(aws.parameters.items()))
            _, snapshot = value.split("\n", 1)
            aws.parameters[name] = f"2000-01-01T00:00:00Z\n{snapshot}"
            return aws.run_worker(command)

        aws.container = expired
    else:
        aws.parameter_error = operation
    calls = []
    aws.execute = lambda *_: calls.append("ran") or {}

    def export() -> bytes:
        if operation == "export":
            raise RuntimeError(AUTH_MARKER.decode())
        return AUTH_SECRET

    with pytest.raises(CloudTrialError) as caught:
        asyncio.run(
            Fargate(replace(CONFIG, auth_parameter_prefix=AUTH_PREFIX)).run(
                "run-1", "a1b2", {"case": "c1"}, tmp_path, auth=export
            )
        )
    assert not calls
    assert AUTH_MARKER.decode() not in str(caught.value) + caplog.text
    if operation in ("export", "PutParameter"):
        assert not aws.operations("RunTask")
    if operation != "DeleteParameter":
        assert not aws.parameters


def _raises(request: dict[str, object], directory: Path) -> dict[str, object]:
    raise RuntimeError("worker crashed")


def _symlink(request: dict[str, object], directory: Path) -> dict[str, object]:
    (directory / "link").symlink_to("/etc/hosts")
    return {"answer": "x"}


def _killed_after_result(aws: FakeAws, *, deprovisioning: bool = False) -> None:
    aws.container = lambda command: aws.run_worker(command) or 137
    if deprovisioning:
        aws.describe_stopped_as = [
            DEPROVISIONING | {"containers": [STOPPED_WORKER | {"exitCode": 137}]},
            {"lastStatus": "STOPPED"},
        ]


@pytest.mark.parametrize(
    ("setup", "failure", "launches"),
    [
        pytest.param(
            lambda aws: setattr(aws, "launch_failures", [{"reason": "RESOURCE:ENI"}]),
            ("launch", None),
            2,
            id="run-task-failures",
        ),
        pytest.param(lambda aws: setattr(aws, "execute", _raises), ("task", 1), 2, id="nonzero-exit"),
        pytest.param(lambda aws: setattr(aws, "execute", _symlink), ("task", 1), 2, id="refused-symlink"),
        pytest.param(
            lambda aws: _killed_after_result(aws, deprovisioning=True), ("task", 137), 1, id="killed-after-result"
        ),
        pytest.param(
            lambda aws: _killed_after_result(aws) or setattr(aws, "describe_glitches", ["error", "UNKNOWN", "MISSING"]),
            ("task", 137),
            1,
            id="killed-after-result-with-uncertain-status",
        ),
        pytest.param(lambda aws: setattr(aws, "container", lambda _: 0), ("result", None), 2, id="no-result"),
        pytest.param(lambda aws: setattr(aws, "container", lambda _: None), ("task", None), 2, id="never-started"),
    ],
)
def test_infrastructure_failures_raise_and_resume_retries_only_without_result(
    aws: FakeAws,
    tmp_path: Path,
    setup: Callable[[FakeAws], None],
    failure: tuple[str, int | None],
    launches: int,
) -> None:
    """Failures raise structured errors, and a resume retries only a stopped attempt that left no result.

    A result whose task did not confirm a zero exit is never reused and never executed again.
    """
    setup(aws)
    directory = tmp_path / "trial"

    with pytest.raises(CloudTrialError) as caught:
        asyncio.run(Fargate(CONFIG).run("run-1", "a1b2", {"case": "c1"}, directory))
    with pytest.raises(CloudTrialError) as again:
        asyncio.run(Fargate(CONFIG).run("run-1", "a1b2", {"case": "c1"}, directory))

    assert (caught.value.kind, caught.value.exit_code) == failure
    assert (again.value.kind, again.value.exit_code) == failure
    assert len(aws.operations("RunTask")) == launches
    assert not aws.describe_stopped_as
    assert not directory.exists() or not _files(directory)


def test_resume_never_scores_a_result_whose_exit_ecs_no_longer_reports(aws: FakeAws, tmp_path: Path) -> None:
    """A controller that died before it saw the stop leaves the exit unknown once ECS forgets the task."""
    asyncio.run(Fargate(CONFIG).run("run-1", "a1b2", {"case": "c1"}, tmp_path / "first"))
    record = json.loads(aws.objects[f"{ATTEMPT}launch.json"])
    forgotten = record | {"arn": "arn:aws:ecs:us-west-2:123456789012:task/evals/gone", "launched": 0}
    aws.objects[f"{ATTEMPT}launch.json"] = json.dumps(forgotten | {"stopped": False, "exit_code": None}).encode()

    with pytest.raises(CloudTrialError) as caught:
        asyncio.run(Fargate(CONFIG).run("run-1", "a1b2", {"case": "c1"}, tmp_path / "again"))

    assert (caught.value.kind, caught.value.exit_code) == ("task", None)
    assert len(aws.operations("RunTask")) == 1
    assert not (tmp_path / "again").exists()


def test_quota_refusal_requires_confirmed_exit_and_preserves_attempt_claim(aws: FakeAws, tmp_path: Path) -> None:
    """A refusal is not a result. A killed worker does not authorize automatic retry."""

    def refuse(request: dict[str, object], directory: Path) -> dict[str, object]:
        raise Throttled(3600, quota=True)

    aws.execute = refuse
    aws.container = lambda command: aws.run_worker(command) or 137
    with pytest.raises(CloudTrialError) as killed:
        asyncio.run(Fargate(CONFIG).run("run-1", "a1b2", {"case": "c1"}, tmp_path))
    assert killed.value.exit_code == 137
    aws.container = aws.run_worker
    with pytest.raises(Throttled) as refused:
        asyncio.run(Fargate(CONFIG).run("run-1", "a1b2", {"case": "c1"}, tmp_path))
    assert refused.value.quota and refused.value.retry_after_s == 3600
    with pytest.raises(ValueError, match="different request"):
        asyncio.run(Fargate(CONFIG).run("run-1", "a1b2", {"case": "changed"}, tmp_path))
    assert len([key for key in aws.objects if key.endswith("/claim.json")]) == 2
    assert not any(key.endswith("/result.json") for key in aws.objects)


@pytest.mark.parametrize("failure", [Throttled(1), TrialFailure("subject", "private detail")])
def test_unmeasured_attempt_returns_its_files_without_a_result(
    aws: FakeAws, tmp_path: Path, failure: Throttled | TrialFailure
) -> None:
    """The files that explain an unmeasured attempt, such as its accounting, reach the controller with the reason."""

    def fail(request: dict[str, object], directory: Path) -> dict[str, object]:
        _writes_artifacts(request, directory)
        raise failure

    aws.execute = fail
    with pytest.raises(type(failure)) as caught:
        asyncio.run(Fargate(CONFIG).run("run-1", "a1b2", {"case": "c1"}, tmp_path / "trial"))

    assert repr(caught.value) == repr(failure)
    assert _files(tmp_path / "trial") == {"logs/trace.txt": b"case c1", "answer.json": b"{}"}
    assert f"{ATTEMPT}result.json" not in aws.objects
    assert b"private detail" not in aws.objects[f"{ATTEMPT}refusal.json"]


def test_refusal_of_an_older_worker_image_keeps_its_reason(aws: FakeAws, tmp_path: Path) -> None:
    """Deployed images that list no files still report the stage that failed."""
    aws.objects[f"{ATTEMPT}refusal.json"] = b'{"kind": "worker_failure", "stage": "subject"}'
    aws.container = lambda _: 0
    with pytest.raises(TrialFailure) as caught:
        asyncio.run(Fargate(CONFIG).run("run-1", "a1b2", {"case": "c1"}, tmp_path))
    assert caught.value.kind == "subject"


@pytest.mark.parametrize("delay", [-1, True, "invalid", float("inf")])
def test_invalid_refusal_is_not_retryable(aws: FakeAws, tmp_path: Path, delay: object) -> None:
    """Malformed cooldowns must not launch new work or expose request content."""
    aws.objects[f"{ATTEMPT}refusal.json"] = json.dumps({"kind": "throttled", "retry_after_s": delay}).encode()
    aws.container = lambda _: 0
    with pytest.raises(CloudTrialError, match="refusal"):
        asyncio.run(Fargate(CONFIG).run("run-1", "a1b2", {"case": "c1"}, tmp_path))


def _forged(aws: FakeAws, manifest: object, files: dict[str, bytes] | None = None) -> Callable[[list[str]], int]:
    def container(command: list[str]) -> int:
        root = command[2].removesuffix("request.json")
        for path, data in (files or {"out.txt": b"hello"}).items():
            aws.objects[f"{root}artifacts/{path}"] = data
        aws.objects[f"{root}result.json"] = json.dumps(manifest).encode()
        return 0

    return container


GOOD = {"path": "out.txt", "size": 5, "sha256": hashlib.sha256(b"hello").hexdigest()}


@pytest.mark.parametrize(
    "manifest",
    [
        pytest.param({"result": {}, "artifacts": [GOOD | {"path": "../escape.txt"}]}, id="parent-segment"),
        pytest.param({"result": {}, "artifacts": [GOOD | {"path": "/abs.txt"}]}, id="absolute"),
        pytest.param({"result": {}, "artifacts": [GOOD | {"path": "a//out.txt"}]}, id="empty-segment"),
        pytest.param({"result": {}, "artifacts": [GOOD | {"path": "C:out.txt"}]}, id="drive"),
        pytest.param({"result": {}, "artifacts": [GOOD | {"sha256": "0" * 64}]}, id="hash-mismatch"),
        pytest.param({"result": {}, "artifacts": [GOOD | {"size": 3}]}, id="longer-than-declared"),
        pytest.param({"result": {}, "artifacts": [GOOD, GOOD]}, id="duplicate"),
        pytest.param({"result": [], "artifacts": []}, id="result-not-object"),
    ],
)
def test_untrusted_result_is_rejected_without_exposing_files(aws: FakeAws, tmp_path: Path, manifest: object) -> None:
    """A result that the agent could forge in S3 never places a file outside or partially inside the directory."""
    aws.container = _forged(aws, manifest)
    directory = tmp_path / "nested" / "trial"

    with pytest.raises(CloudTrialError) as caught:
        asyncio.run(Fargate(CONFIG).run("run-1", "a1b2", {"case": "c1"}, directory))

    assert caught.value.kind == "result"
    assert not [p for p in tmp_path.rglob("*") if p.is_file()]


def test_artifact_paths_that_name_one_local_file_never_publish_wrong_bytes(aws: FakeAws, tmp_path: Path) -> None:
    """Paths that differ only in case fail before publication where the file system folds case."""
    files = {"Trace.txt": b"upper", "trace.txt": b"lower!"}
    entries = [{"path": p, "size": len(d), "sha256": hashlib.sha256(d).hexdigest()} for p, d in files.items()]
    aws.container = _forged(aws, {"result": {}, "artifacts": entries}, files)
    probe = tmp_path / "probe"
    probe.mkdir()
    (probe / "A").touch()
    directory = tmp_path / "trial"

    if (probe / "a").exists():
        with pytest.raises(CloudTrialError) as caught:
            asyncio.run(Fargate(CONFIG).run("run-1", "a1b2", {"case": "c1"}, directory))
        assert caught.value.kind == "result"
        assert not _files(directory)
    else:
        assert asyncio.run(Fargate(CONFIG).run("run-1", "a1b2", {"case": "c1"}, directory)) == {}
        assert _files(directory) == files


@pytest.mark.parametrize("style", ["asyncio", "anyio"])
@pytest.mark.parametrize(
    ("phase", "exit_code"),
    [
        ("launching", None),
        ("running", None),
        ("published", 143),
        pytest.param("published", 0, id="published-clean-exit"),
    ],
)
def test_cancellation_stops_owned_task_and_resume_repeats_only_unpublished_work(
    aws: FakeAws, tmp_path: Path, phase: str, exit_code: int | None, style: str
) -> None:
    """Cancelling a trial stops its task, also mid-launch; a resume executes it again only when it left no result.

    `asyncio` cancels the task once, as a direct caller does. `anyio` cancels a task group scope, which keeps
    cancelling until the trial returns, as Inspect does when the CLI receives Ctrl+C.
    """
    executing = threading.Event()

    def until_stopped(request: dict[str, object], directory: Path) -> dict[str, object]:
        executing.set()
        aws.stopped.wait(5)
        raise RuntimeError("terminated by the stop signal")

    if phase == "launching":
        aws.hold_launch.clear()
        aws.container = lambda command: aws.stopped.wait(5) and None
    elif phase == "running":
        aws.execute = until_stopped
    else:
        aws.container = lambda command: aws.run_worker(command) or (aws.stopped.wait(5) and exit_code)
        if exit_code == 0:
            aws.describe_stopped_as = [DEPROVISIONING, {"lastStatus": "STOPPED"}]
    started = {
        "launching": lambda: aws.operations("RunTask"),
        "running": executing.is_set,
        "published": lambda: f"{ATTEMPT}result.json" in aws.objects,
    }[phase]
    config = replace(CONFIG, auth_parameter_prefix=AUTH_PREFIX) if phase == "launching" else CONFIG

    async def run(fargate: Fargate, directory: Path) -> dict[str, object]:
        return await fargate.run("run-1", "a1b2", {"case": "c1"}, directory, auth=lambda: AUTH_SECRET)

    async def cancel() -> None:
        fargate = Fargate(config)
        if style == "asyncio":
            trial = asyncio.create_task(run(fargate, tmp_path / "first"))
            await _until(started)
            trial.cancel()
            aws.hold_launch.set()
            with pytest.raises(asyncio.CancelledError):
                await trial
            return
        async with anyio.create_task_group() as group:
            group.start_soon(run, fargate, tmp_path / "first")
            await _until(started)
            group.cancel_scope.cancel()
            aws.hold_launch.set()

    asyncio.run(cancel())
    for thread in aws.threads:
        thread.join(5)

    assert aws.stops == list(aws.tasks)
    assert len(aws.stops) == 1
    assert not aws.describe_stopped_as, "cancellation must wait for the task stop"
    if phase == "launching":
        assert [op for op, _ in aws.parameter_calls] == ["PutParameter", "DeleteParameter"]
        assert not aws.parameters
    aws.container, aws.execute = aws.run_worker, lambda request, directory: {"answer": request["case"]}
    if exit_code in (None, 0):
        result = asyncio.run(run(Fargate(config), tmp_path / "again"))
        assert result == {"answer": "c1"}
    else:
        with pytest.raises(CloudTrialError) as caught:
            asyncio.run(Fargate(CONFIG).run("run-1", "a1b2", {"case": "c1"}, tmp_path / "again"))
        assert (caught.value.kind, caught.value.exit_code) == ("task", 143)
    assert len(aws.operations("RunTask")) == (2 if exit_code is None else 1)


def test_stuck_task_is_stopped_after_max_task_seconds(aws: FakeAws, tmp_path: Path) -> None:
    """A task that outlives max_task_seconds is stopped and reported as an infrastructure failure."""

    def stuck(request: dict[str, object], directory: Path) -> dict[str, object]:
        aws.stopped.wait(5)
        raise RuntimeError("terminated by the stop signal")

    aws.execute = stuck

    with pytest.raises(CloudTrialError) as caught:
        asyncio.run(Fargate(replace(CONFIG, max_task_seconds=0.2)).run("run-1", "a1b2", {"case": "c1"}, tmp_path))

    assert (caught.value.kind, caught.value.exit_code) == ("task", 1)
    assert "max_task_seconds" in caught.value.detail
    assert aws.stops == list(aws.tasks)


@pytest.mark.parametrize("with_auth", [False, True])
def test_launch_with_unknown_outcome_halts_admission_and_resume_reuses_its_token(
    aws: FakeAws, tmp_path: Path, with_auth: bool
) -> None:
    """After a RunTask error the controller launches nothing more; a resume names the same client token."""
    aws.run_task_error = True
    config = replace(CONFIG, auth_parameter_prefix=AUTH_PREFIX) if with_auth else CONFIG
    fargate = Fargate(config)
    exports = []

    def export() -> bytes:
        exports.append(1)
        return AUTH_SECRET

    async def run(controller: Fargate, trial_id: str) -> dict[str, object]:
        return await controller.run("run-1", trial_id, {"case": trial_id}, tmp_path / trial_id, auth=export)

    async def scenario() -> tuple[CloudTrialError, CloudTrialError]:
        errors = []
        for trial_id in ("t1", "t2"):
            with pytest.raises(CloudTrialError) as caught:
                await run(fargate, trial_id)
            errors.append(caught.value)
        return errors[0], errors[1]

    failed, halted = asyncio.run(scenario())
    aws.run_task_error = False
    if with_auth:
        assert not aws.parameters and len(exports) == 1
        with pytest.raises(CloudTrialError) as recovered:
            asyncio.run(run(Fargate(config), "t1"))
        assert recovered.value.kind == "task" and len(exports) == 1
    resumed = asyncio.run(run(Fargate(config), "t1"))

    assert (failed.kind, halted.kind, resumed) == ("aws", "aws", {"answer": "t1"})
    assert "admission halted" in halted.detail
    first, second, *retries = aws.operations("RunTask")
    assert first["clientToken"] == second["clientToken"]
    if with_auth:
        assert len(exports) == 2 and len(retries) == 1 and retries[0]["clientToken"] != first["clientToken"]
    else:
        assert not exports and not retries


@pytest.mark.parametrize("glitches", [[], ["MISSING", "error", "UNKNOWN", "MISSING", "error"]])
def test_admission_bounds_concurrent_tasks(aws: FakeAws, tmp_path: Path, glitches: list[str]) -> None:
    """No more than max_tasks tasks run at once, also while ECS cannot confirm a status, and every trial completes."""

    def brief(request: dict[str, object], directory: Path) -> dict[str, object]:
        time.sleep(0.02)
        return {"answer": request["case"]}

    aws.execute = brief
    aws.describe_glitches = glitches
    fargate = Fargate(replace(CONFIG, max_tasks=2))

    async def scenario() -> list[dict[str, object]]:
        trials = [fargate.run("run-1", f"t{i}", {"case": i}, tmp_path / str(i)) for i in range(5)]
        return list(await asyncio.gather(*trials))

    assert asyncio.run(scenario()) == [{"answer": i} for i in range(5)]
    assert aws.peak == 2


@pytest.mark.parametrize(("retried_own_claim", "refused"), [(True, False), (False, True)])
def test_worker_executes_a_trial_at_most_once(aws: FakeAws, retried_own_claim: bool, refused: bool) -> None:
    """A second worker for a claimed trial refuses to execute; an SDK retry of the worker's own claim proceeds."""
    calls: list[object] = []
    key = "paired/runs/run-1/a1b2/request.json"
    aws.objects[key] = b'{"case": "c1"}'

    def execute(request: dict[str, object], directory: Path) -> dict[str, object]:
        calls.append(request["case"])
        return {"answer": request["case"]}

    if retried_own_claim:
        aws.fail_first_put = "claim.json"
    else:
        work(BUCKET, key, execute)

    if refused:
        with pytest.raises(CloudTrialError) as caught:
            work(BUCKET, key, execute)
        assert caught.value.kind == "claimed"
    else:
        work(BUCKET, key, execute)
    assert calls == ["c1"]
    assert json.loads(aws.objects["paired/runs/run-1/a1b2/result.json"])["result"] == {"answer": "c1"}


def test_worker_checks_the_request_before_claiming(aws: FakeAws) -> None:
    """A worker that cannot use its request fails without a claim, so nothing marks the attempt as executed."""
    aws.objects["paired/runs/run-1/a1b2/request.json"] = b"[]"

    with pytest.raises(ValueError, match="JSON object"):
        work(BUCKET, "paired/runs/run-1/a1b2/request.json", lambda request, directory: {})

    assert "paired/runs/run-1/a1b2/claim.json" not in aws.objects


def test_mapped_case_launches_its_own_task_definition(aws: FakeAws, tmp_path: Path) -> None:
    """A case with an entry runs its own pinned worker, and every other case keeps the shared one."""
    controller = Fargate(replace(CONFIG, case_task_definitions={"c1": "evals-c1:3"}))
    for case in ("c1", "c2"):
        asyncio.run(controller.run("run-1", case, {"case": case}, tmp_path / case, case=case))
    assert [launch["taskDefinition"] for launch in aws.operations("RunTask")] == ["evals-c1:3", "evals-worker:7"]


@pytest.mark.parametrize(
    "change",
    [
        {"task_definition": "evals-worker"},
        {"task_definition": "evals-worker:latest"},
        {"case_task_definitions": {"c1": "evals-c1"}},
        {"case_task_definitions": {"": "evals-c1:1"}},
        {"case_task_definitions": ["evals-c1:1"]},
        {"assign_public_ip": "ENABLED"},
        {"subnets": ()},
        {"security_groups": "sg-1"},
        {"prefix": "paired/../runs"},
        {"prefix": "/paired"},
        {"max_tasks": 0},
        {"max_task_seconds": 0},
        {"auth_parameter_prefix": "bench"},
        {"auth_parameter_prefix": "/bench/"},
        {"auth_parameter_prefix": "/bench//attempt"},
        {"auth_parameter_prefix": "/bench/../attempt"},
        {"auth_parameter_prefix": "/aws/attempt"},
        {"auth_parameter_prefix": "/bench/one two"},
        {"auth_parameter_prefix": "/a" * 15},
    ],
)
def test_config_rejects_unsafe_settings_and_round_trips_json(change: dict[str, object]) -> None:
    """The config is plain JSON, and settings that could launch an unpinned or ambiguous task are refused."""
    assert CloudConfig.from_json(CONFIG.to_json()) == CONFIG
    assert "case_task_definitions" not in json.loads(CONFIG.to_json())
    mapped = replace(CONFIG, case_task_definitions={"c1": "evals-c1:3"})
    assert CloudConfig.from_json(mapped.to_json()) == mapped
    with pytest.raises(ValueError):
        CloudConfig.from_json(json.dumps(json.loads(CONFIG.to_json()) | change))
