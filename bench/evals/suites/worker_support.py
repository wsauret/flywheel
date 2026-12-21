"""Controller mechanisms shared by the native Flywheel evaluation suites."""

import json
import os
import subprocess
import sys
from collections.abc import Generator, Sequence
from contextlib import contextmanager
from pathlib import Path
from time import monotonic_ns
from typing import Literal
from uuid import uuid4

import anyio

from paired_evals import EvalsError, Throttled

BUN = ["bun", "--conditions=browser", "run"]
PROVIDERS = ("chatgpt", "claude_agent_sdk", "openai_api", "anthropic_api", "opencode_go")


@contextmanager
def progress(
    suite: Literal["coding", "guidance"], stage: Literal["task", "staging", "verification"], *, enabled: bool = True
) -> Generator[None]:
    """Send one start and result to the worker log without waiting for the log sink."""
    if not enabled:
        yield
        return

    def emit(event: str, elapsed_ms: int) -> None:
        record = {"kind": "eval_progress", "suite": suite, "stage": stage, "event": event, "elapsedMs": elapsed_ms}
        try:
            fd = os.open("/dev/fd/1", os.O_WRONLY | os.O_APPEND | os.O_NONBLOCK)
            try:
                os.write(fd, (json.dumps(record) + "\n").encode())
            finally:
                os.close(fd)
        except OSError:
            pass  # The log is not a measurement dependency.

    started = monotonic_ns()
    emit("started", 0)
    try:
        yield
    except BaseException:
        emit("failed", (monotonic_ns() - started) // 1_000_000)
        raise
    else:
        emit("finished", (monotonic_ns() - started) // 1_000_000)


async def native(command: Sequence[str], *, cwd: Path, env: dict[str, str], snapshot: bytes) -> int:
    """Pass trusted progress separately. Capture and discard both arbitrary native output streams."""
    try:
        fd = os.dup(1)
    except OSError:
        return (await anyio.run_process(command, cwd=cwd, env=env, input=snapshot, check=False)).returncode
    try:
        return (
            await anyio.run_process(
                command,
                cwd=cwd,
                env={**env, "FLYWHEEL_WORKER_PROGRESS_FD": str(fd)},
                input=snapshot,
                check=False,
                pass_fds=(fd,),
            )
        ).returncode
    finally:
        os.close(fd)


def image(repo: Path, label: str, revisions: set[str], *options: str) -> str:
    """Reuse the image tagged by all of its inputs, otherwise build that exact tag."""
    command = [sys.executable, str(repo / f"bench/evals/{label}_image.py"), *options]
    for revision in sorted(revisions):
        command.extend(["--revision", revision])

    def builder(*args: str) -> str:
        return subprocess.run([*command, *args], cwd=repo, stdout=subprocess.PIPE, text=True, check=True).stdout.strip()

    tag = builder("--print-tag")
    inspect = subprocess.run(["docker", "image", "inspect", tag], capture_output=True, check=False)
    if inspect.returncode and builder() != tag:
        raise EvalsError(f"the {label} image inputs changed during the build")
    return tag


def snapshot(data: bytes, provider: str) -> bytes:
    """Check selection here. The native reader owns strict credential decoding."""
    try:
        snapshot = json.loads(data)
    except ValueError:
        snapshot = None
    if isinstance(snapshot, dict) and snapshot.get("profile") == "benchmark":
        credentials, logins = snapshot.get("credentials"), snapshot.get("externalLogins", {})
        selected, other = (logins, credentials) if provider == "claude_agent_sdk" else (credentials, logins)
        if other == {} and isinstance(selected, dict) and list(selected) == [provider]:
            match provider, selected[provider]:
                case "claude_agent_sdk", [{"access": str() as token}] if token:
                    return data
                case "chatgpt", [{"credential": {"type": "oauth", "access": str() as token}}] if token:
                    return data
                case "opencode_go", [{"credential": {"type": "api_key", "key": str() as key}}] if key:
                    return data
                case (("openai_api" | "anthropic_api"), {"type": "api_key", "key": str() as key}) if key:
                    return data
    raise EvalsError("expected one benchmark snapshot for the selected provider")


def auth(repo: Path, *args: str) -> bytes:
    """Resolve a profile or export an access-only snapshot without forwarding diagnostics."""
    result = subprocess.run(
        [*BUN, str(repo / "bench/chat-ab/guidance-auth.ts"), *args], cwd=repo, capture_output=True, check=False
    )
    if result.returncode == 64:
        raise EvalsError(
            "Claude setup token unavailable or ambiguous. Set CLAUDE_CODE_OAUTH_TOKEN or select "
            "flywheel-claude-oauth-token or flywheel-claude-oauth-token-2 with GUIDANCE_CLAUDE_KEYCHAIN_ITEM."
        )
    if result.returncode == 65:
        raise EvalsError("Select a profile with one ChatGPT account.")
    if result.returncode:
        raise EvalsError("guidance auth failed; check the selected profile and provider account")
    return result.stdout


async def docker(
    label: str,
    request: Path,
    output: Path,
    snapshot: bytes,
    image: str,
    entrypoint: str,
    arguments: Sequence[str],
    *,
    network_none: bool = False,
) -> int:
    """Launch one named disposable worker; remove it if the Docker client is canceled."""
    name = f"{label}-{uuid4().hex}"
    command = [
        "docker",
        "run",
        "--rm",
        "--init",
        "-i",
        "--pull=never",
        *(["--network", "none"] if network_none else []),
        "--name",
        name,
        "--mount",
        f"type=bind,src={request},dst=/opt/controller/request.json,readonly",
        "--mount",
        f"type=bind,src={output},dst=/opt/controller/evidence",
        "--entrypoint",
        entrypoint,
        image,
        *arguments,
    ]
    code = None

    async def launch() -> None:
        nonlocal code
        code = (await anyio.run_process(command, input=snapshot, check=False)).returncode

    try:
        # A plain asyncio cancellation lets run_process wait for normal exit. A task group cancels the CLI too.
        async with anyio.create_task_group() as group:
            group.start_soon(launch)
    finally:
        # Losing the Docker client does not stop the container.
        if code not in (0, 75):
            with anyio.CancelScope(shield=True):
                await anyio.run_process(["docker", "rm", "--force", name], check=False)
    assert code is not None
    return code


def refusal(code: int, output: Path) -> None:
    """Translate only a valid native exit-75 refusal into a retry signal."""
    if code != 75 or (output / "trial.json").exists():
        return
    try:
        record = json.loads((output / "throttle.json").read_bytes())
        if set(record) == {"kind", "retry_after_s"} and record["kind"] in ("throttled", "quota"):
            raise Throttled(record["retry_after_s"], quota=record["kind"] == "quota")
    except (OSError, ValueError, TypeError, OverflowError) as error:
        raise EvalsError("invalid native provider refusal") from error
