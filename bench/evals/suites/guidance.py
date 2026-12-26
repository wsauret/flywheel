"""Run one native guidance cell per Docker container or Fargate task.

A live plan pins both source revisions. Each trial measures one arm, case and one-based repeat. Only local
execution builds the image. Cloud workers use a per-attempt snapshot or the task definition's secret.

    evals run bench/evals/suites/guidance.py --baseline REF --candidate REF --set model=ID [--set effort=LEVEL]
        [--set auth_profile=ID] [--set provider=ID[,ID]...] --repeats N --run-dir RUN_DIR --execute

A replay reads and grades an existing native campaign and starts nothing. Each side's commit and any setting that it
names must match a treatment of that campaign::

    evals run bench/evals/suites/guidance.py --baseline REF --candidate REF --set replay=CAMPAIGN_DIR \
        --run-dir RUN_DIR --execute

The primary metric ``passed`` needs a resolved change, a complete run, and every applicable native process check; the
fourteen checks, acceptance, and usage are reported beside it. A replay refuses a case whose rubric or fixture changed
after the campaign ran. ``--set rubric=current`` scores such a case with the current rubric as diagnostics: its
``exploratory`` metric is 1 and its ``passed`` is unknown, so the comparison has no verdict. The paid judge of
challenge decisions stays ``bench/chat-ab/challenge-score.ts``.
"""

import hashlib
import json
import os
import subprocess
from collections.abc import Mapping, Sequence
from functools import cache
from pathlib import Path
from runpy import run_path
from statistics import fmean
from tempfile import TemporaryDirectory

import anyio

from paired_evals import JSON, Arm, Case, EvalsError, Grader, Metric, Observation, Suite, Treatment, Trial
from paired_evals.cloud_auth import HANDOFF_SECONDS, worker_snapshot
from paired_evals.planning import share_resolution

REPO = Path(__file__).resolve().parents[3]
NATIVE = REPO / "bench" / "chat-ab"
_SUPPORT = Path(__file__).with_name("worker_support.py")
_WORKER = run_path(str(_SUPPORT))
_IMAGE = run_path(str(REPO / "bench/evals/guidance_image.py"))
_REPORT = run_path(str(Path(__file__).with_name("flywheel_report.py")))
BUN = _WORKER["BUN"]
_snapshot = _WORKER["snapshot"]
DRIVER = "bench/chat-ab/guidance-trial.ts"
NATIVE_IDS: dict[Arm, str] = {"baseline": "control", "candidate": "candidate"}
SHARED = (("model", "model"), ("effort", "effort"), ("auth_profile", "authProfile"))
SETTINGS = frozenset({"model", "effort", "auth_profile", "provider", "replay", "rubric", *_WORKER["PROMPT_SETTINGS"]})
USAGE = ("tokens", "requests", "parent_requests", "child_sessions", "approvals")


def _native(*args: str) -> dict:
    """Runs a read-only mode of the native guidance command and returns its JSON."""
    command = [*BUN, str(NATIVE / "guidance.ts"), *args]
    result = subprocess.run(
        command, cwd=REPO, env={"PATH": os.environ["PATH"]}, capture_output=True, text=True, check=False
    )
    if result.returncode:
        if args[0] == "--evidence":
            raise EvalsError("cannot read guidance evidence; check the native campaign manifest and ledger")
        raise EvalsError("cannot load guidance identities; check the checkout and Bun dependencies")
    return json.loads(result.stdout)


def _revision(ref: str) -> str:
    """Returns the commit that ``ref`` names, as the native campaign resolves it."""
    command = ["git", "rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}"]
    result = subprocess.run(command, cwd=REPO, capture_output=True, text=True, check=False)
    if result.returncode:
        raise EvalsError(f"{ref!r} names no commit")
    return result.stdout.strip()


def _evidence(campaign: Path) -> dict:
    """Returns the native evidence of a campaign: its identity, manifest, scored cells, and changed rubrics."""
    manifest = campaign / "campaign.json"
    if not manifest.is_file():
        raise EvalsError(f"{campaign} holds no native guidance campaign")
    ledger = campaign / "events.jsonl"
    stamp = hashlib.sha256(manifest.read_bytes() + (ledger.read_bytes() if ledger.is_file() else b"")).hexdigest()
    return _scored(str(campaign), stamp)


@cache
def _scored(campaign: str, _stamp: str) -> dict:
    """Scores a campaign once for each state of its ledger."""
    return _native("--evidence", campaign)


def _fields(value: JSON) -> dict:
    """Returns a JSON object that this module or the native command wrote, for reading its fields."""
    assert isinstance(value, dict)
    return value


def _record(evidence: dict, cell: dict) -> dict:
    """Returns the scored record of one completed native cell."""
    found = next((record for record in evidence["records"] if record["cell"] == cell), None)
    if found is None:
        raise LookupError(f"native cell {cell['treatment']}/{cell['task']}/{cell['repeat']} has not completed")
    return found


def _validate_settings(settings: Mapping[str, str]) -> None:
    unknown = sorted(set(settings) - SETTINGS)
    if unknown:
        raise EvalsError(f"unknown guidance settings: {', '.join(unknown)}; use {', '.join(sorted(SETTINGS))}")


@cache
def _controller() -> str:
    """Bind live execution on both hosts without pinning unrelated source or platform-specific image tags."""
    # Case identities cover the fixture and scripted answers. Include the code that applies them and isolates trials.
    benchmark = REPO / "src/orchestration/modules/development/benchmark"
    inputs = (
        NATIVE / "arms.ts",
        NATIVE / "benchmark-infrastructure.ts",
        NATIVE / "campaign-artifacts.ts",
        NATIVE / "campaign-execution.ts",
        NATIVE / "campaign-policy.ts",
        NATIVE / "campaign-runner.ts",
        NATIVE / "campaign-store.ts",
        NATIVE / "campaign-subject.ts",
        NATIVE / "challenge-reply.ts",
        NATIVE / "chat-family.ts",
        NATIVE / "chat-store.ts",
        NATIVE / "guidance-auth.ts",
        NATIVE / "guidance-campaign.ts",
        NATIVE / "guidance-capacity.ts",
        NATIVE / "guidance-cases.ts",
        NATIVE / "tasks.ts",
        NATIVE / "worker-providers.ts",
        NATIVE / "worker-trial.ts",
        REPO / "bench/shared/claude-setup-token.ts",
        REPO / "bench/evals/Dockerfile.guidance",
        _SUPPORT,
        REPO / "bench/evals/guidance_image.py",
        REPO / "src/orchestration/agent-runtime/llm/stream/provider-failure.ts",
        REPO / "src/orchestration/app-service/auth/headless/benchmark-auth-file.ts",
        benchmark / "accounting/accounting.ts",
        benchmark / "accounting/evidence.ts",
        benchmark / "execution/headless-execution.ts",
        benchmark / "execution/artifact-capture.ts",
        benchmark / "implement-task/junit-report.ts",
        benchmark / "tasks/task-schema.ts",
    )
    digest = hashlib.sha256(_SCORER)
    for path in inputs:
        digest.update(b"\0")
        digest.update(path.read_bytes())
    return digest.hexdigest()


def _live(revision: str, settings: Mapping[str, str], profile: str | None, *, worker: bool = False) -> dict:
    if "rubric" in settings:
        raise EvalsError("rubric=current applies only to a replay")
    model = settings.get("model")
    if not model or not profile:
        raise EvalsError(
            "a live guidance run requires --set model=ID and --set auth_profile=ID or FLYWHEEL_AUTH_PROFILE"
        )
    provider = _WORKER["provider_list"](
        settings.get("provider", "claude_agent_sdk" if model.startswith("claude-") else "chatgpt")
    )
    effort = settings.get("effort", "high")
    if effort not in _IDENTITIES["efforts"]:
        raise EvalsError(f"choose a guidance effort: {', '.join(_IDENTITIES['efforts'])}")
    prompt = _WORKER["prompt_pin"](REPO, revision, settings, None if worker else _IMAGE["prompt_identity"])
    if prompt:
        controller = (
            (REPO / "controller.sha256").read_text().strip()
            if worker
            else share_resolution(_IMAGE["controller_digest"], _IMAGE["HARNESS_CODE"], _IMAGE["HARNESS_DATA"])
        )
    else:
        controller = _controller()
    return {
        "auth_profile": profile,
        "controller": controller,
        "effort": effort,
        "model": model,
        "provider": provider,
        "revision": revision,
        **prompt,
    }


def _resolve(ref: str, settings: Mapping[str, str]) -> JSON:
    """Pins a side to a commit with its settings, or to the matching treatments of a replayed campaign."""
    _validate_settings(settings)
    revision = _revision(ref)
    if "replay" not in settings:
        return _live(revision, settings, settings.get("auth_profile") or os.environ.get("FLYWHEEL_AUTH_PROFILE"))
    if set(settings) & set(_WORKER["PROMPT_SETTINGS"]):
        raise EvalsError("a native replay cannot select a prompt treatment")
    if "provider" in settings:
        raise EvalsError("a native replay does not select a provider")
    if settings.get("rubric", "current") != "current":
        raise EvalsError("the only rubric setting is rubric=current")
    campaign = Path(settings["replay"]).resolve()
    evidence = _evidence(campaign)
    matches = [
        treatment["id"]
        for treatment in evidence["manifest"]["treatments"]
        if treatment["revision"] == revision
        and all(settings.get(key, treatment[field]) == treatment[field] for key, field in SHARED)
    ]
    if not matches:
        raise EvalsError(f"{ref} ({revision[:12]}) with these settings ran in no treatment of {campaign}")
    return {
        "campaign": evidence["identity"],
        "native_treatments": matches,
        "replay": str(campaign),
        "revision": revision,
        "rubric_changed": evidence["rubricChanged"],
    }


def _bind(campaign: Path, cases: Sequence[Case], treatments: Mapping[Arm, Treatment], repeats: int) -> None:
    """Refuse a replay when its treatments, cases or repeats do not match the plan."""
    manifest = _evidence(campaign)["manifest"]
    recorded = {treatment["id"]: treatment for treatment in manifest["treatments"]}
    for arm, native_id in NATIVE_IDS.items():
        treatment, identity = recorded.get(native_id), _fields(treatments[arm].identity)
        if treatment is None or treatment["revision"] != identity["revision"]:
            raise EvalsError(
                f"{arm} is {identity['revision'][:12]}, but native treatment {native_id} ran another revision"
            )
        for key, field in SHARED:
            wanted = treatments[arm].settings.get(key)
            if wanted is not None and wanted != treatment[field]:
                raise EvalsError(
                    f"{arm} needs {key} {wanted}, but native treatment {native_id} ran {key} {treatment[field]}"
                )
    recorded_cases = {task["id"]: task["contentIdentity"] for task in manifest["tasks"]}
    for case in cases:
        if case.id not in recorded_cases:
            raise EvalsError(f"native campaign {campaign} has no task {case.id}")
    if repeats > manifest["repeats"]:
        raise EvalsError(f"native campaign {campaign} repeat count is {manifest['repeats']}, not {repeats}")
    changed = [case.id for case in cases if recorded_cases[case.id] != _content(case)]
    if changed and any(treatment.settings.get("rubric") != "current" for treatment in treatments.values()):
        raise EvalsError(
            f"the rubric or fixture of {', '.join(changed)} changed after the native campaign ran; add --set "
            "rubric=current to score it with the current rubric as exploratory evidence"
        )


def _account(treatment: Treatment) -> tuple[str, str]:
    identity = _fields(treatment.identity)
    return identity["auth_profile"], identity["provider"]


def _validate_plan(treatments: Mapping[Arm, Treatment], cloud: bool) -> None:
    _WORKER["validate_prompt_plan"]([_fields(treatment.identity) for treatment in treatments.values()])
    replays = {_fields(treatment.identity).get("replay") for treatment in treatments.values()}
    if len(replays) != 1:
        raise EvalsError("both sides must replay the same native campaign, or both must run live")
    providers = {_fields(treatment.identity).get("provider", "") for treatment in treatments.values()}
    if len(providers) != 1 and any("," in provider for provider in providers):
        raise EvalsError("a list of providers must be the same in both arms")
    if cloud:
        if None not in replays:
            raise EvalsError("a native replay must run locally")
        if len({_account(treatment) for treatment in treatments.values()}) != 1:
            raise EvalsError("the Fargate snapshot requires one provider and auth profile for both arms")


def _resolve_worker(_ref: str, settings: Mapping[str, str], pinned: JSON) -> JSON:
    """Match the controller's pin against the image, never a worker checkout or login."""
    _validate_settings(settings)
    if os.environ.get("GUIDANCE_WORKER") != "1" or "replay" in settings:
        raise EvalsError("expected a live trial in the guidance worker image")
    identity = _fields(pinned)
    revision = identity["revision"]
    installed = json.loads((REPO / "revisions.json").read_bytes())
    if revision not in installed or not (REPO.parent / "treatments" / revision).is_dir():
        raise EvalsError("the guidance worker image lacks the planned revision")
    return _live(revision, settings, settings.get("auth_profile") or identity["auth_profile"], worker=True)


def _image(revisions: set[str], *options: str) -> str:
    return _WORKER["image"](REPO, "guidance", revisions, *options)


def _auth(*args: str) -> bytes:
    return _WORKER["auth"](REPO, *args)


def _export_snapshot(profile: str, provider: str, handoff_s: int = 0) -> bytes:
    return _snapshot(_auth(profile, provider, str(3600 + handoff_s)), provider)


def _cloud_auth(trial: Trial) -> bytes:
    return _export_snapshot(*_account(trial.treatment), HANDOFF_SECONDS)


async def _docker(request: Path, output: Path, snapshot: bytes, image: str) -> int:
    return await _WORKER["docker"](
        "guidance", request, output, snapshot, image, "bun", [*BUN[1:], DRIVER, "run", "request.json", "evidence"]
    )


async def _launch(request: Path, output: Path, snapshot: bytes, image: str | None) -> None:
    if image is not None:
        code = await _docker(request, output, snapshot, image)
    else:
        command = [*BUN, DRIVER, "run", str(request), str(output)]
        env = {"PATH": os.environ["PATH"], "GUIDANCE_WORKER": "1"}
        code = await _WORKER["native"](command, cwd=REPO, env=env, snapshot=snapshot)
    _WORKER["refusal"](code, output)
    if code:
        stage = {
            64: "worker setup failed; check the pinned image and writable output mount",
            65: "invalid access-only snapshot; export one account for the selected provider",
            66: "preflight failed; check the model, effort and provider route in the pinned revision",
            67: "fixture setup failed; check the image's fixture commits and dependency cache",
            68: "subject failed; check headless protocol support in the pinned revision",
            69: "evidence capture failed; check the private output directory and available space",
        }.get(code)
        if stage:
            raise _WORKER["stage_failure"](code, f"guidance {stage}")
        raise _WORKER["stage_failure"](code, f"guidance trial failed (exit {code})")


def _portable(directory: Path, request: dict) -> tuple[dict, dict]:
    """Trust only a fresh native score bound to the requested cell and its retained outcome."""
    trial = json.loads((directory / "trial.json").read_bytes())
    if any(trial[key] != value for key, value in request.items()):
        raise EvalsError("guidance evidence does not match the planned trial")
    prompt = _WORKER["prompt_evidence_binding"](directory, trial, request)
    result = subprocess.run(
        [*BUN, str(NATIVE / "guidance-trial.ts"), "grade", str(directory)],
        cwd=REPO,
        env={"PATH": os.environ["PATH"]},
        capture_output=True,
        check=False,
    )
    if result.returncode:
        raise EvalsError("native guidance evidence is missing or invalid")
    return json.loads(result.stdout) | {"requestsByProvider": trial.get("requestsByProvider")}, prompt


class _Guidance:
    """Only a local live invocation holds a prepared image and host credentials."""

    def __init__(self) -> None:
        self.image: str | None = None
        self.profiles: dict[str, str] = {}
        self.snapshots: dict[tuple[str, str], bytes] = {}

    def capacity_key(self, treatment: Treatment) -> str:
        """Group local profile aliases together. The host selects one Claude token independently of the profile."""
        if "replay" in treatment.settings:
            return "replay"
        profile, provider = _account(treatment)
        return provider if provider == "claude_agent_sdk" else f"{provider}:{self.profiles.get(profile, profile)}"

    def setup(
        self,
        _run_dir: Path,
        cases: Sequence[Case],
        treatments: Mapping[Arm, Treatment],
        repeats: int,
        cloud: bool,
        pending: frozenset[Arm],
    ) -> None:
        """Bind historical evidence or prepare one local image and one export per account."""
        if cloud:
            return
        if replay := _fields(treatments["baseline"].identity).get("replay"):
            _bind(Path(replay), cases, treatments, repeats)
            return
        pins = [_fields(treatment.identity) for treatment in treatments.values()]
        revisions = {pin["revision"] for pin in pins}
        options = _WORKER["prompt_image_options"](pins[0])
        self.image = _image(revisions, *options)
        if options and self.image != "flywheel-guidance:" + _IMAGE["worker_image_digest"](
            sorted(revisions), pins[0]["controller"], pins[0]["prompt"]["sha256"]
        ):
            raise EvalsError("the guidance image does not match the planned controller and delta")
        selected = [_account(value) for arm, value in treatments.items() if arm in pending]
        self.profiles = {
            name: _auth("--resolve-profile", name).decode().strip() for name in dict.fromkeys(p for p, _ in selected)
        }
        accounts = dict.fromkeys((self.profiles[name], provider) for name, provider in selected)
        self.snapshots = {(profile, provider): _export_snapshot(profile, provider) for profile, provider in accounts}

    async def run(self, trial: Trial) -> Observation:
        """Measure one cell. Infrastructure failures leave a gap, not a product score."""
        identity = _fields(trial.treatment.identity)
        binding: dict[str, JSON]
        if replay := identity.get("replay"):
            evidence = _evidence(Path(replay))
            cell: dict[str, JSON] = {
                "treatment": NATIVE_IDS[trial.arm],
                "task": trial.case.id,
                "repeat": trial.repeat - 1,
            }
            record = _record(evidence, cell)
            task = next(task for task in evidence["manifest"]["tasks"] if task["id"] == trial.case.id)
            binding = {
                "campaign": replay,
                "identity": evidence["identity"],
                "cell": cell,
                "attempt": record["attemptId"],
                "artifacts": record["artifacts"],
                "case_identity": task["contentIdentity"],
            }
        else:
            request: dict[str, JSON] = {
                "case": trial.case.id,
                "contentIdentity": _content(trial.case),
                "arm": trial.arm,
                "repeat": trial.repeat,
                **{key: identity[key] for key in ("revision", "model", "effort", "provider")},
                **_WORKER["prompt_trial_fields"](identity),
            }
            worker = self.image is None
            with _WORKER["progress"]("guidance", "task", enabled=worker):
                if worker:
                    if os.environ.get("GUIDANCE_WORKER") != "1":
                        raise EvalsError("guidance execution requires a prepared image")
                    snapshot = _snapshot(worker_snapshot(), identity["provider"])
                else:
                    profile, provider = _account(trial.treatment)
                    snapshot = self.snapshots[self.profiles[profile], provider]
                with TemporaryDirectory() as staging:
                    path = Path(staging) / "request.json"
                    path.write_text(json.dumps(request))
                    path.chmod(0o600)
                    await _launch(path, trial.artifacts, snapshot, self.image)
                with _WORKER["progress"]("guidance", "verification", enabled=worker):
                    record, prompt = await anyio.to_thread.run_sync(_portable, trial.artifacts, request)
            binding = {
                "request": request,
                "case_identity": request["contentIdentity"],
                **prompt,
            }
        requests = record["requests"] or {}
        return Observation(
            data={
                **binding,
                "guidance_checks": {
                    name: {key: value for key, value in check.items() if key in ("status", "position", "evidence")}
                    for name, check in (record["checks"] or {}).items()
                },
                "measures": {
                    "outcome": record["outcome"],
                    "tokens": record["tokens"],
                    "requests": requests.get("total"),
                    "parent_requests": requests.get("parent"),
                    "child_sessions": record["childSessions"],
                    "approvals": record["approvals"],
                },
            },
            billed_usd=record["billedUsd"],
            equivalent_usd=record["estimatedUsd"],
            wall_s=record["wallSeconds"],
            requests_by_provider=record.get("requestsByProvider"),
        )


def _content(case: Case) -> str:
    """Returns the native content identity of a planned case."""
    return str(_fields(case.input)["contentIdentity"])


def _grade(case: Case, observation: JSON, artifacts: Path) -> dict[str, float | None]:
    """Scores the observed cell's retained evidence again with the native scorer and maps it to metrics.

    ``passed`` is 1 when the cell's change resolves acceptance, its run completed, and every native process check
    that applies passed; 0 when any of them failed; unknown when the process or acceptance evidence is unavailable,
    or when the case's rubric or fixture changed after the cell ran. Usage is what the trial observed.
    """
    data = _fields(observation)
    prompt_verified = True
    if "request" in data:
        record, prompt = _portable(artifacts, data["request"])
        if data.get("promptEvidence") != prompt.get("promptEvidence"):
            raise EvalsError("guidance prompt verification changed after the trial")
        prompt_verified = prompt.get("promptVerified", True)
    else:
        evidence = _evidence(Path(data["campaign"]))
        cell = data["cell"]
        record = _record(evidence, cell)
        bound = (evidence["identity"], record["attemptId"], record["artifacts"])
        if bound != (data["identity"], data["attempt"], data["artifacts"]):
            raise ValueError(f"the retained evidence of {cell['task']}:{cell['treatment']}:{cell['repeat']} changed")
    checks: dict | None = record["checks"]
    statuses = [None if checks is None else checks[check]["status"] for check in CHECKS]
    values: dict[str, float | None] = {
        check: {"pass": 1.0, "fail": 0.0}.get(status or "") for check, status in zip(CHECKS, statuses, strict=True)
    }
    applicable = [value for value in values.values() if value is not None]
    unknown = statuses.count("unknown")
    acceptance, measures = record["acceptance"], data["measures"]
    exploratory = data["case_identity"] != _content(case)
    passed = None
    if checks is not None and acceptance is not None and not exploratory and prompt_verified:
        if not acceptance["resolved"] or measures["outcome"] != "complete" or 0.0 in applicable:
            passed = 0.0
        elif not unknown:
            passed = 1.0
    return values | {
        "passed": passed,
        "process_pass_rate": fmean(applicable) if applicable else None,
        "evidence_unavailable": float(checks is None),
        "checks_not_applicable": None if checks is None else float(statuses.count("not-applicable")),
        "checks_unknown": None if checks is None else float(unknown),
        "unrecorded_files": None if checks is None else float(len(record["unrecordedFiles"])),
        "exploratory": float(exploratory),
        "acceptance_score": None if acceptance is None else float(acceptance["score"]),
        "acceptance_resolved": None if acceptance is None else float(acceptance["resolved"]),
        **{name: measures[name] for name in USAGE},
    }


_IDENTITIES = _native("--identities")
CHECKS: tuple[str, ...] = tuple(_IDENTITIES["checks"])
_SCORER = b"\0".join(
    path.read_bytes()
    for path in (
        Path(__file__),
        _SUPPORT,
        REPO / DRIVER,
        NATIVE / "guidance-score.ts",
        NATIVE / "guidance-report.ts",
        NATIVE / "acceptance.ts",
    )
)
_guidance = _Guidance()

suite = Suite(
    name="flywheel-guidance",
    version="1",
    cases=[
        Case(
            id=case["id"],
            version=case["contentIdentity"][:12],
            input={"kind": case["kind"], "contentIdentity": case["contentIdentity"]},
        )
        for case in _IDENTITIES["cases"]
    ],
    run=_guidance.run,
    grader=Grader(
        version=f"1-{hashlib.sha256(_SCORER).hexdigest()[:12]}",
        metrics=[
            Metric("passed", "higher"),
            Metric("process_pass_rate", "descriptive"),
            *(Metric(check, "higher") for check in CHECKS),
            Metric("evidence_unavailable", "lower"),
            Metric("checks_not_applicable", "descriptive"),
            Metric("checks_unknown", "descriptive"),
            Metric("unrecorded_files", "descriptive"),
            Metric("exploratory", "descriptive"),
            Metric("acceptance_score", "higher"),
            Metric("acceptance_resolved", "higher"),
            *(Metric(name, "descriptive") for name in USAGE),
        ],
        primary="passed",
        grade=_grade,
    ),
    resolve=_resolve,
    capacity_key=_guidance.capacity_key,
    resolve_worker=_resolve_worker,
    validate_plan=_validate_plan,
    setup=_guidance.setup,
    cloud_auth=_cloud_auth,
    balance_pair_order=True,
    report=_REPORT["write_report"],
    needs_admission=_WORKER["needs_admission"],
    observation_gap=_WORKER["observation_gap"],
    comparison_gate=_REPORT["comparison_gate"],
    historical_cases=[
        Case(case["id"], previous[:12], {"kind": case["kind"], "contentIdentity": previous})
        for case in _IDENTITIES["cases"]
        if (previous := case.get("historicalContentIdentity"))
    ],
)
