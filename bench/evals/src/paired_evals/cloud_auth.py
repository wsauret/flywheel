"""Deliver one access-only snapshot to the worker that claims its cloud attempt."""

import json
import logging
import os
import re
from collections.abc import Callable, Generator
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import UTC, datetime, timedelta

import boto3
from botocore.client import BaseClient
from botocore.exceptions import BotoCoreError, ClientError

from paired_evals import EvalsError

AUTH_ENV = "PAIRED_EVALS_AUTH_PARAMETER"
AUTH_REQUEST = "_paired_evals_auth_handoff"
HANDOFF_SECONDS = 15 * 60
_PATH = re.compile(r"(?:/[a-zA-Z0-9_.-]+){1,14}")
_SNAPSHOT: ContextVar[bytes | None] = ContextVar("worker_auth_snapshot", default=None)
_SSM_CALL: ContextVar[bool] = ContextVar("private_ssm_call", default=False)


def valid_prefix(prefix: object) -> bool:
    """Check that an absolute SSM path has room for the attempt token and ARN prefix."""
    return (
        isinstance(prefix, str)
        and len(prefix) <= 900
        and bool(_PATH.fullmatch(prefix))
        and not prefix[1:].lower().startswith(("aws", "ssm"))
        and not {".", ".."}.intersection(prefix.split("/"))
    )


# Botocore logs request and response bodies at DEBUG. Filter only the SSM calls that carry snapshots,
# not concurrent S3/ECS work or the rest of the application's logging.
for _logger in ("botocore.endpoint", "botocore.parsers"):
    logging.getLogger(_logger).addFilter(lambda _record: not _SSM_CALL.get())


def _call(operation: Callable, /, **arguments: object) -> tuple[dict, str | None]:
    scope = _SSM_CALL.set(True)
    try:
        return operation(**arguments), None
    except ClientError as error:
        return {}, error.response.get("Error", {}).get("Code", "unknown")
    except BotoCoreError:
        return {}, "unknown"
    finally:
        _SSM_CALL.reset(scope)


def _client(region: str | None = None) -> BaseClient:
    try:
        return boto3.client("ssm", region_name=region)
    except (ClientError, BotoCoreError):
        pass
    raise EvalsError("cannot configure the cloud auth store")


def _value(export: Callable[[], bytes], timestamp: str) -> str | None:
    try:
        snapshot = export()
        if isinstance(snapshot, bytes) and 0 < len(snapshot) <= 8192 - len(timestamp) - 1:
            return f"{timestamp}\n{snapshot.decode()}"
    except Exception:
        # An exporter error can carry its captured output. Do not propagate it or its traceback.
        pass
    return None


def stage(parameter: str, region: str, export: Callable[[], bytes]) -> None:
    """Create the attempt's encrypted snapshot, without replacing an earlier write of the same attempt."""
    ssm = _client(region)
    expires = datetime.now(UTC) + timedelta(seconds=HANDOFF_SECONDS)
    timestamp = expires.isoformat(timespec="milliseconds").replace("+00:00", "Z")
    value = _value(export, timestamp)
    if value is None:
        raise EvalsError("cloud auth export failed; check the planned provider and profile")
    _, error = _call(
        ssm.put_parameter,
        Name=parameter,
        Value=value,
        Type="SecureString",
        Tier="Advanced",
        Overwrite=False,
        Policies=json.dumps([{"Type": "Expiration", "Version": "1.0", "Attributes": {"Timestamp": timestamp}}]),
    )
    del value
    if error not in (None, "ParameterAlreadyExists"):
        raise EvalsError("could not stage the cloud auth snapshot")


def discard(parameter: str, region: str | None = None) -> None:
    """Delete an unused snapshot. An already consumed or expired parameter is absent."""
    _, error = _call(_client(region).delete_parameter, Name=parameter)
    if error not in (None, "ParameterNotFound"):
        raise EvalsError("could not delete the cloud auth snapshot")


def _consume(parameter: str) -> bytes:
    ssm = _client()
    response, error = _call(ssm.get_parameter, Name=parameter, WithDecryption=True)
    if error is not None:
        raise EvalsError("cloud auth snapshot is unavailable")
    _, error = _call(ssm.delete_parameter, Name=parameter)
    if error is not None:
        raise EvalsError("could not consume the cloud auth snapshot")
    try:
        data = response["Parameter"]
        expiry, _, snapshot = data["Value"].partition("\n")
        if (
            snapshot
            and data["Type"] == "SecureString"
            and data["Name"] == parameter
            and datetime.fromisoformat(expiry) > datetime.now(UTC)
        ):
            return snapshot.encode()
    except (KeyError, AttributeError, ValueError, TypeError):
        pass
    raise EvalsError("cloud auth snapshot is invalid or expired")


@contextmanager
def claimed_snapshot(parameter: str | None) -> Generator[None]:
    """Expose a consumed snapshot only during execution of the worker that claimed its attempt."""
    scope = _SNAPSHOT.set(_consume(parameter) if parameter is not None else None)
    try:
        yield
    finally:
        _SNAPSHOT.reset(scope)


def worker_snapshot() -> bytes:
    """Read the attempt's bytes, or the legacy environment when no handoff was requested."""
    snapshot = _SNAPSHOT.get()
    if snapshot is not None:
        return snapshot
    if AUTH_ENV in os.environ:
        raise EvalsError("the cloud auth snapshot was not claimed")
    return os.environ.get("FLYWHEEL_AUTH_SNAPSHOT", "").encode()
