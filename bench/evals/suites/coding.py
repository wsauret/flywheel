"""Compare Flywheel revisions on pinned coding tasks with their original verifiers."""

import hashlib
import json
import os
import re
import subprocess
import sys
from collections.abc import Mapping, Sequence
from functools import cache
from math import isfinite
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory

import anyio

from paired_evals import JSON, Arm, Case, EvalsError, Grader, Metric, Observation, Suite, Treatment, Trial, TrialFailure
from paired_evals.cloud_auth import HANDOFF_SECONDS, worker_snapshot
from paired_evals.planning import digest

_REPO = Path(__file__).resolve().parents[3]
_HERE = Path(__file__).resolve().parent
_SUPPORT = _HERE / "worker_support.py"
_PHASES = _HERE / "coding_worker.py"
_WORKER = run_path(str(_SUPPORT))
_REPORT = run_path(str(_HERE / "flywheel_report.py"))
_NATIVE = run_path(str(_PHASES))
_IMAGE = run_path(str(_HERE.parent / "coding_image.py"))
_CASES = json.loads((_HERE.parent / "coding_cases.json").read_bytes())
_SETTINGS = ("auth_profile", "model", "effort", "provider", *_WORKER["PROMPT_SETTINGS"])


def _object(value: JSON) -> dict:
    if not isinstance(value, dict):
        raise EvalsError("expected a coding evidence object")
    return value


def _read_object(path: Path) -> dict:
    try:
        return _object(json.loads(path.read_bytes()))
    except (OSError, ValueError) as error:
        raise EvalsError(f"missing or invalid coding evidence: {path.name}") from error


def _sha(path: Path) -> str:
    try:
        with path.open("rb") as stream:
            return hashlib.file_digest(stream, "sha256").hexdigest()
    except OSError as error:
        raise EvalsError(f"missing coding evidence: {path.name}") from error


@cache
def _controller() -> str:
    return _IMAGE["controller_identity"]()


@cache
def _efforts() -> tuple[str, ...]:
    result = subprocess.run(
        [
            "bun",
            "-e",
            'import {SELECTABLE_EFFORTS} from "./src/infra/providers/llm/models/reasoning-effort.ts";'
            "console.log(JSON.stringify(SELECTABLE_EFFORTS));",
        ],
        cwd=_REPO,
        env={"PATH": os.environ["PATH"]},
        capture_output=True,
        check=True,
    )
    return tuple(json.loads(result.stdout))


def _identity(
    revision: str, settings: Mapping[str, str], profile: str | None, controller: str, *, worker: bool = False
) -> dict[str, JSON]:
    if set(settings) - set(_SETTINGS):
        raise EvalsError(f"choose coding settings from {', '.join(_SETTINGS)}")
    model = settings.get("model")
    if not model or not profile:
        raise EvalsError("coding trials require --set model=ID and --set auth_profile=ID or FLYWHEEL_AUTH_PROFILE")
    provider = settings.get("provider", "claude_agent_sdk" if model.startswith("claude-") else "chatgpt")
    effort = settings.get("effort", "high")
    if provider not in _WORKER["PROVIDERS"] or effort not in _efforts():
        raise EvalsError("unsupported coding provider or effort")
    return {
        "revision": revision,
        "auth_profile": profile,
        "controller": controller,
        "model": model,
        "effort": effort,
        "provider": provider,
        **_WORKER["prompt_pin"](_REPO, revision, settings, None if worker else _IMAGE["prompt_identity"]),
    }


def _resolve(ref: str, settings: Mapping[str, str]) -> JSON:
    git = subprocess.run(
        ["git", "--no-replace-objects", "rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}"],
        cwd=_REPO,
        capture_output=True,
        text=True,
        check=False,
    )
    if git.returncode or not re.fullmatch(r"[a-f0-9]{40}", revision := git.stdout.strip()):
        raise EvalsError(f"{ref!r} names no commit")
    profile = settings.get("auth_profile") or os.environ.get("FLYWHEEL_AUTH_PROFILE")
    try:
        controller = _controller()
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        raise EvalsError("cannot identify coding controller inputs") from error
    return _identity(revision, settings, profile, controller)


def _resolve_worker(_ref: str, settings: Mapping[str, str], pinned: JSON) -> JSON:
    if os.environ.get("CODING_WORKER") != "1":
        raise EvalsError("expected the coding worker image")
    pin = _object(pinned)
    revision = pin.get("revision", "")
    installed = json.loads((_REPO / "revisions.json").read_bytes())
    if not re.fullmatch(r"[a-f0-9]{40}", revision) or revision not in installed:
        raise EvalsError("the coding image lacks the planned revision")
    if not (_REPO.parent / "treatments" / revision).is_dir():
        raise EvalsError("the coding image lacks the planned revision")
    try:
        controller = (_REPO / "controller.sha256").read_text().strip()
    except OSError as error:
        raise EvalsError("the coding image lacks a controller identity") from error
    if not re.fullmatch(r"[a-f0-9]{64}", controller):
        raise EvalsError("the coding image has an invalid controller identity")
    return _identity(
        revision, settings, settings.get("auth_profile") or pin.get("auth_profile"), controller, worker=True
    )


def _validate_plan(treatments: Mapping[Arm, Treatment], _cloud: bool) -> None:
    identities = [_object(treatment.identity) for treatment in treatments.values()]
    _WORKER["validate_prompt_plan"](identities)
    for field in ("model", "effort", "provider", "auth_profile", "controller"):
        if len({identity[field] for identity in identities}) != 1:
            raise EvalsError(f"coding comparisons require the same {field} in both arms")


def _request(trial: Trial) -> dict[str, JSON]:
    pin = _object(trial.treatment.identity)
    case = _object(trial.case.input)
    return {
        "case": trial.case.id,
        "contentIdentity": digest(case),
        "arm": trial.arm,
        "repeat": trial.repeat,
        "base": case["base"],
        "agent_s": case["agent_s"],
        **{name: pin[name] for name in ("revision", "model", "effort", "provider")},
        **_WORKER["prompt_trial_fields"](pin),
    }


def _native_trial(output: Path, request: dict) -> dict:
    trial = _read_object(output / "trial.json")
    if not all(key in trial and digest(trial[key]) == digest(value) for key, value in request.items()):
        raise EvalsError("coding evidence does not match the planned trial")
    if trial.get("status") not in ("completed", "timeout"):
        raise EvalsError("coding trial did not produce a measured outcome")
    for key, path in (("patch", "model.patch"), ("lookupEvidence", "lookup-events.jsonl")):
        ref = trial.get(key)
        if trial["status"] == "timeout" and key in trial and ref is None:
            if key == "lookupEvidence" or trial.get("patchCollection") in ("failed", "timeout"):
                continue
        if ref != {"path": path, "sha256": _sha(output / path)}:
            raise EvalsError(f"coding trial has invalid {key} evidence")
    for name in ("wallSeconds", "billedUsd", "estimatedUsd", "childSessions"):
        value = trial[name]
        if value is not None and (type(value) not in (int, float) or not isfinite(value) or value < 0):
            raise EvalsError(f"coding trial has invalid {name}")
    return trial


def _reward(output: Path) -> dict | None:
    verifier = output / "verifier"
    process = verifier / "process.json"
    if not process.is_file() or _read_object(process).get("exit") != 0:
        return None
    path = verifier / "reward.json"
    if not path.is_file():
        return None
    reward = _read_object(path)
    if type(reward.get("reward")) is not int or reward["reward"] not in (0, 1):
        raise EvalsError("coding verifier has no binary reward")
    for prefix in ("f2p", "p2p"):
        passed, total = reward.get(f"{prefix}_passed"), reward.get(f"{prefix}_total")
        if type(passed) is not int or type(total) is not int or not 0 <= passed <= total:
            raise EvalsError("coding verifier has invalid feature or preservation counts")
    return reward


def _observe(output: Path, request: dict) -> Observation:
    trial = _native_trial(output, request)
    reward = _reward(output)
    if reward is None and trial["status"] == "completed":
        raise TrialFailure("verifier_unavailable", "coding verifier did not produce a verdict")
    return Observation(
        data=_binding(output, request, trial, reward),
        billed_usd=trial["billedUsd"],
        equivalent_usd=trial["estimatedUsd"],
        wall_s=trial["wallSeconds"],
    )


def _binding(output: Path, request: dict, trial: dict, reward: dict | None) -> dict[str, JSON]:
    return {
        "request": request,
        "trial_sha256": _sha(output / "trial.json"),
        "reward_sha256": _sha(output / "verifier/reward.json") if reward is not None else None,
        **_WORKER["prompt_evidence_binding"](output, trial, request),
    }


def _lookup_review(output: Path, trial_hash: str, trial: dict) -> bool | None:
    # Review is an offline annotation alongside the run, never a change to completed trial artifacts.
    if len(output.parents) < 5 or output.parents[3].name != "trials":
        return None
    review = output.parents[4] / "coding-reviews.json"
    if not review.is_file() or (entry := _read_object(review).get(trial_hash)) is None:
        return None
    if (
        not isinstance(entry, dict)
        or type(entry.get("confirmedSolutionLookup")) is not bool
        or not entry.get("evidence")
        or not isinstance(entry["evidence"], str)
        or trial.get("lookupEvidence") is None
    ):
        raise EvalsError("invalid coding integrity review")
    return entry["confirmedSolutionLookup"]


def _grade(case: Case, observation: JSON, output: Path) -> dict[str, float | None]:
    """Read immutable original verdicts without starting the subject, verifier or provider."""
    data = _object(observation)
    request = data["request"]
    case_data = _object(case.input)
    trial = _native_trial(output, request)
    reward = _reward(output)
    if (
        request["case"] != case.id
        or request["contentIdentity"] != digest(case_data)
        or request["base"] != case_data["base"]
        or request["agent_s"] != case_data["agent_s"]
        or _binding(output, request, trial, reward) != data
    ):
        raise EvalsError("coding artifacts or case identity changed")
    confirmed = _lookup_review(output, data["trial_sha256"], trial)
    completed = trial["status"] == "completed"
    if reward is None and completed:
        raise EvalsError("coding verifier did not produce a verdict")
    return {
        "passed": (
            None
            if data.get("promptVerified") is False
            else float(completed and not confirmed and reward is not None and reward["reward"] == 1)
        ),
        "original_reward": None if reward is None else float(reward["reward"]),
        "feature_failures": None if reward is None else float(reward["f2p_total"] - reward["f2p_passed"]),
        "preservation_failures": None if reward is None else float(reward["p2p_total"] - reward["p2p_passed"]),
        "patch_apply_failed": None if reward is None else float(reward.get("apply_failed") == 1),
        "timed_out": float(not completed),
        "confirmed_solution_lookup": None if confirmed is None else float(confirmed),
        "child_sessions": trial["childSessions"],
    }


def _check_subject(code: int, output: Path) -> None:
    _WORKER["refusal"](code, output)
    if code:
        raise _WORKER["stage_failure"](code, f"coding native subject was not measured (exit {code})")


def _case(request: dict) -> dict:
    case = _CASES.get(request.get("case"))
    if (
        case is None
        or request.get("contentIdentity") != digest(case)
        or request.get("base") != case["base"]
        or request.get("agent_s") != case["agent_s"]
    ):
        raise EvalsError("coding worker request does not match its pinned case")
    return case


async def _subject(path: Path, request: dict, output: Path, snapshot: bytes) -> int:
    case = _case(request)
    instruction = Path("/opt/cases") / request["case"] / "instruction.md"
    if _sha(instruction) != case["files"]["instruction.md"]:
        raise EvalsError("coding worker instruction does not match the package pin")
    return await _NATIVE["subject"](path, request, output, snapshot)


async def _verify(request: dict, output: Path, *, network_filter: bool) -> None:
    case = _case(request)
    if _native_trial(output, request)["patch"] is None:
        raise EvalsError("coding verifier requires a committed patch capture")
    tests = Path("/opt/cases") / request["case"]
    pins = {name for name in case["files"] if name.startswith("tests/")}
    if any(_sha(tests / name) != case["files"][name] for name in pins):
        raise EvalsError("coding worker tests do not match the package pin")
    with _WORKER["progress"]("coding", "verification"):
        await _NATIVE["verify"](request, output, case["verifier_s"], sorted(pins), network_filter=network_filter)


def _export_snapshot(trial: Trial, profile: str, handoff_s: int = 0) -> bytes:
    provider = _object(trial.treatment.identity)["provider"]
    # The subject clock starts after container startup and checkout staging.
    minimum = str(_object(trial.case.input)["agent_s"] + 300 + handoff_s)
    return _WORKER["snapshot"](_WORKER["auth"](_REPO, profile, provider, minimum), provider)


def _cloud_auth(trial: Trial) -> bytes:
    return _export_snapshot(trial, _object(trial.treatment.identity)["auth_profile"], HANDOFF_SECONDS)


class _Coding:
    def __init__(self) -> None:
        self.image: str | None = None
        self.profile: str | None = None

    def setup(
        self,
        _run_dir: Path,
        _cases: Sequence[Case],
        treatments: Mapping[Arm, Treatment],
        _repeats: int,
        cloud: bool,
        _pending: frozenset[Arm],
    ) -> None:
        """Only local execution prepares a Docker image and resolves the selected account."""
        if cloud:
            return
        identities = [_object(treatment.identity) for treatment in treatments.values()]
        selected = identities[0]
        task_dir = os.environ.get("CODING_TASK_DIR") or str(Path.home() / ".cache/harbor/tasks/packages/datacurve")
        revisions = {identity["revision"] for identity in identities}
        options = _WORKER["prompt_image_options"](selected)
        image = _WORKER["image"](_REPO, "coding", revisions, "--task-dir", task_dir, *options)
        if image != _IMAGE["coding_image_tag"](
            sorted(revisions), selected["controller"], options[-1] if options else None
        ):
            raise EvalsError("the coding image does not match the planned controller")
        self.profile = _WORKER["auth"](_REPO, "--resolve-profile", selected["auth_profile"]).decode().strip()
        self.image = image

    async def run(self, trial: Trial) -> Observation:
        """Run one measured cell, distinguishing product timeouts and measurement gaps."""
        request = _request(trial)
        provider = _object(trial.treatment.identity)["provider"]
        output = trial.artifacts.resolve()
        with _WORKER["progress"]("coding", "task", enabled=self.image is None), TemporaryDirectory() as staging:
            path = Path(staging) / "request.json"
            path.write_text(json.dumps(request))
            path.chmod(0o600)
            image = self.image
            if image is not None and self.profile is not None:
                snapshot = await anyio.to_thread.run_sync(_export_snapshot, trial, self.profile)
                code = await self._local("subject", path, output, snapshot, image)
            else:
                if os.environ.get("CODING_WORKER") != "1":
                    raise EvalsError("coding execution requires a prepared image")
                snapshot = _WORKER["snapshot"](worker_snapshot(), provider)
                code = await _subject(path, request, output, snapshot)
            _check_subject(code, output)
            native = _native_trial(output, request)
            if native["patch"] is not None:
                try:
                    if image is None:
                        await _verify(request, output, network_filter=True)
                    elif code := await self._local("verify", path, output, b"", image):
                        raise EvalsError(f"coding verifier setup failed (exit {code})")
                except (EvalsError, OSError, subprocess.SubprocessError):
                    if native["status"] != "timeout":
                        raise
            return _observe(output, request)

    @staticmethod
    async def _local(phase: str, path: Path, output: Path, snapshot: bytes, image: str) -> int:
        return await _WORKER["docker"](
            f"coding-{phase}",
            path,
            output,
            snapshot,
            image,
            "/opt/evals/bin/python",
            ["-I", "bench/evals/suites/coding.py", phase],
            network_none=phase == "verify",
        )


_coding = _Coding()
suite = Suite(
    name="flywheel-coding",
    version="1",
    cases=[Case(case_id, pin["package"], pin) for case_id, pin in _CASES.items()],
    run=_coding.run,
    grader=Grader(
        version=f"1-{digest([_sha(path) for path in (Path(__file__), _SUPPORT)])[:12]}",
        primary="passed",
        metrics=[
            Metric("passed", "higher", binary=True),
            Metric("original_reward", "descriptive"),
            Metric("feature_failures", "lower"),
            Metric("preservation_failures", "lower"),
            Metric("patch_apply_failed", "lower"),
            Metric("timed_out", "lower"),
            Metric("confirmed_solution_lookup", "descriptive"),
            Metric("child_sessions", "descriptive"),
        ],
        grade=_grade,
    ),
    resolve=_resolve,
    resolve_worker=_resolve_worker,
    validate_plan=_validate_plan,
    setup=_coding.setup,
    cloud_auth=_cloud_auth,
    report=_REPORT["write_report"],
    needs_admission=_WORKER["needs_admission"],
    observation_gap=_WORKER["observation_gap"],
    comparison_gate=_REPORT["comparison_gate"],
    balance_pair_order=True,
    separate_measured_cost=True,
    interpretation=(
        "Model and effort are matched for root Chat only. Child routing follows each tested revision. "
        "Native evidence lists observed child requests; reported total cost includes children when measured. "
        "The verdict describes this panel, not a demonstrated improvement or regression."
    ),
)


async def _local_phase(phase: str) -> int:
    # Docker's private mount contract is shared with guidance. The verifier container has --network none.
    if os.environ.get("CODING_WORKER") != "1":
        raise EvalsError("expected the coding worker image")
    path = _REPO / "request.json"
    request = _read_object(path)
    output = _REPO / "evidence"
    if phase == "subject":
        snapshot = _WORKER["snapshot"](sys.stdin.buffer.read(), request["provider"])
        return await _subject(path, request, output, snapshot)
    if phase != "verify":
        raise EvalsError("unknown coding worker phase")
    await _verify(request, output, network_filter=False)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(anyio.run(_local_phase, sys.argv[1]))
    except (EvalsError, OSError, subprocess.SubprocessError):
        sys.stderr.write("coding worker phase failed\n")
        sys.exit(64)
