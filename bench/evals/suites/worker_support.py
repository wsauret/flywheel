"""Controller mechanisms shared by the native Flywheel evaluation suites."""

import hashlib
import json
import os
import re
import subprocess
import sys
from collections.abc import Callable, Generator, Mapping, Sequence
from contextlib import contextmanager
from pathlib import Path
from time import monotonic_ns
from typing import Literal
from uuid import uuid4

import anyio

from paired_evals import JSON, EvalsError, Observation, Throttled, Treatment, TrialFailure
from paired_evals.planning import share_resolution

BUN = ["bun", "--conditions=browser", "run"]
PROVIDERS = ("chatgpt", "claude_agent_sdk", "openai_api", "anthropic_api", "opencode_go", "omp_pass")
PROMPT_SETTINGS = ("prompt_delta", "prompt_mode")
PROMPT_RECEIPT_VERSION = 2
_SHA256 = re.compile(r"[0-9a-f]{64}")
STAGES = {
    64: "setup",
    65: "auth_snapshot",
    66: "preflight",
    67: "fixture",
    68: "subject",
    69: "capture",
    70: "patch_collection_timeout",
}


def provider_list(setting: str) -> str:
    """Return one spelling for each set of providers, because Flywheel orders the routes itself."""
    names = setting.split(",")
    if len(set(names)) != len(names) or not set(names) <= set(PROVIDERS):
        raise EvalsError(f"provider takes one or more of {', '.join(PROVIDERS)}, separated by commas, each once")
    return ",".join(name for name in PROVIDERS if name in names)


def prompt_pin(
    repo: Path, revision: str, settings: Mapping[str, str], compile_pin: Callable[[str, str], dict] | None = None
) -> dict:
    """Resolve a private file on the controller, or the sealed manifest in the worker."""
    sha = settings.get("prompt_delta")
    manifest = repo / "prompt-treatment/manifest.json"
    if sha is None:
        if "prompt_mode" in settings or (compile_pin is None and manifest.exists()):
            raise EvalsError("a prompt mode or prompt image requires prompt_delta")
        return {}
    mode = settings.get("prompt_mode", "paired")
    if mode not in ("paired", "unchanged"):
        raise EvalsError("prompt_mode must be paired or unchanged")
    try:
        if compile_pin is None:
            installed = json.loads(manifest.read_bytes())
            pin = installed["pin"]
            if installed["revision"] != revision or pin["sha256"] != sha:
                raise ValueError("the prompt image does not match the planned revision and delta")
        else:
            pin = share_resolution(compile_pin, revision, sha)
    except (OSError, KeyError):
        raise EvalsError("the worker lacks its prompt treatment manifest") from None
    except ValueError as error:
        raise EvalsError(str(error)) from None
    if pin["target"] == "core-system":
        raise EvalsError(
            "the bundled core prompt is inactive in root paired Chat; choose chat-body or engineering-doctrine"
        )
    return {"prompt": {**pin, "mode": mode}}


def validate_prompt_plan(identities: Sequence[dict]) -> None:
    """A prompt comparison changes only the selected rule, even for a local run."""
    baseline, candidate = identities
    if not any("prompt" in pin for pin in identities):
        return
    for field in ("prompt", "revision", "controller", "model", "effort", "provider", "auth_profile"):
        if baseline.get(field) != candidate.get(field):
            raise EvalsError(f"prompt comparisons require the same {field} in both arms")


def prompt_image_options(identity: dict) -> tuple[str, ...]:
    """Pass a digest, never a private filename or its content."""
    return ("--prompt-delta", identity["prompt"]["sha256"]) if "prompt" in identity else ()


def prompt_trial_fields(identity: dict) -> dict:
    """Bind prompt trials to the same controller and private delta as their plan."""
    return {"prompt": identity["prompt"], "controller": identity["controller"]} if "prompt" in identity else {}


def prompt_evidence_binding(directory: Path, trial: dict, request: dict) -> dict:
    """Hash-check the content-free rendered prompt evidence before an observation or grade can bind to it."""
    if "prompt" not in request:
        return {}
    path = directory / "prompt-evidence.json"
    ref = trial.get("promptEvidence")
    try:
        data = path.read_bytes()
        if ref != {"path": path.name, "sha256": hashlib.sha256(data).hexdigest()}:
            raise ValueError
        proof = json.loads(data)
        if (
            proof["version"] not in (1, PROMPT_RECEIPT_VERSION)
            or proof["prompt"] != request["prompt"]
            or proof["arm"] != request["arm"]
            or type(proof["verified"]) is not bool
        ):
            raise ValueError
    except (OSError, ValueError, TypeError, KeyError):
        return {"promptEvidence": None, "promptVerified": False}
    if proof["version"] == PROMPT_RECEIPT_VERSION:
        return {
            "promptEvidence": ref,
            "promptVerified": verified_prompt_proof(proof, request),
            "promptReceiptVersion": PROMPT_RECEIPT_VERSION,
        }
    return {"promptEvidence": ref, "promptVerified": proof["verified"]}


def needs_admission(treatment: Treatment) -> bool:
    """Track controller policy only for an experiment with a private prompt pin."""
    return isinstance(treatment.identity, dict) and "prompt" in treatment.identity


def observation_gap(observation: Observation) -> str | None:
    """Keep the subject outcome even when its proof cannot settle the requested prompt experiment."""
    data = observation.data
    if not isinstance(data, dict) or "promptVerified" not in data:
        return None
    if data.get("promptVerified") is True and data.get("promptReceiptVersion") == PROMPT_RECEIPT_VERSION:
        return None
    return "prompt_evidence_unverified"


def verified_prompt_proof(proof: dict, request: dict) -> bool:
    """Recognize only current, complete receipts with an observed root tool surface and route."""
    if (
        proof.get("version") != PROMPT_RECEIPT_VERSION
        or proof.get("prompt") != request.get("prompt")
        or proof.get("arm") != request.get("arm")
        or proof.get("verified") is not True
        or proof.get("gaps") != []
    ):
        return False
    requests = proof.get("requests")
    if not isinstance(requests, list) or not all(
        isinstance(item, dict)
        and type(item.get("root")) is bool
        and isinstance(item.get("toolSurfaceSha256"), str)
        and _SHA256.fullmatch(item["toolSurfaceSha256"])
        for item in requests
    ):
        return False
    roots = [item for item in requests if item["root"]]
    return bool(roots) and all(
        all(item.get(key) == request.get(key) for key in ("model", "effort"))
        and item.get("provider") in request["provider"].split(",")
        for item in roots
    )


def stage_failure(code: int, message: str) -> TrialFailure:
    """Retain a bounded stage even when the native job produced no observation."""
    return TrialFailure(STAGES.get(code, "unknown"), message)


@contextmanager
def progress(
    suite: Literal["coding", "guidance"],
    stage: Literal["task", "staging", "verification", "verifier_rerun", "supplementary_check"],
    *,
    enabled: bool = True,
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


def _one_account(provider: str, value: JSON) -> bool:
    match provider, value:
        case "claude_agent_sdk", [{"access": str() as secret}]:
            return bool(secret)
        case "chatgpt", [{"credential": {"type": "oauth", "access": str() as secret}}]:
            return bool(secret)
        case (("opencode_go" | "omp_pass"), [{"credential": {"type": "api_key", "key": str() as secret}}]):
            return bool(secret)
        case (("openai_api" | "anthropic_api"), {"type": "api_key", "key": str() as secret}):
            return bool(secret)
    return False


def snapshot(data: bytes, provider: str) -> bytes:
    """Require one account for each listed provider and nothing else. The native reader owns strict decoding."""
    try:
        snapshot = json.loads(data)
    except ValueError:
        snapshot = None
    if isinstance(snapshot, dict) and snapshot.get("profile") == "benchmark":
        credentials, logins = snapshot.get("credentials"), snapshot.get("externalLogins", {})
        if (
            isinstance(credentials, dict)
            and isinstance(logins, dict)
            and sorted([*credentials, *logins]) == sorted(provider.split(","))
            and all(
                _one_account(name, (logins if name == "claude_agent_sdk" else credentials).get(name))
                for name in provider.split(",")
            )
        ):
            return data
    raise EvalsError("expected one benchmark snapshot with one account for each selected provider")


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
