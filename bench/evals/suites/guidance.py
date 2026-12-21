"""Flywheel's guidance suite: the native guidance campaign as a paired evaluation.

Every case of ``bench/chat-ab/guidance/cases.json`` is a case here, with its native content identity. The native
command ``bench/chat-ab/guidance.ts`` owns the fixtures, the scripted person, the cell isolation, and the process
score; this module only binds its campaigns to trials and maps its records to metrics. Baseline is the native
``control`` treatment and candidate is the native ``candidate`` treatment; repeat ``n`` is native repeat ``n - 1``.

A live run spends model quota once, in one native campaign that ``prepare`` runs, or resumes, in ``RUN_DIR/native``::

    evals run bench/evals/suites/guidance.py --baseline REF --candidate REF --set model=ID [--set effort=LEVEL]
        [--set auth_profile=ID] --repeats N --run-dir RUN_DIR --execute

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
from statistics import fmean

from paired_evals import JSON, Arm, Case, EvalsError, Grader, Metric, Observation, Suite, Treatment, Trial

REPO = Path(__file__).resolve().parents[3]
NATIVE = REPO / "bench" / "chat-ab"
NATIVE_IDS: dict[Arm, str] = {"baseline": "control", "candidate": "candidate"}
SHARED = (("model", "model"), ("effort", "effort"), ("auth_profile", "authProfile"))
SETTINGS = frozenset({"model", "effort", "auth_profile", "replay", "rubric"})
USAGE = ("tokens", "requests", "parent_requests", "child_sessions", "approvals")


def _native(*args: str) -> dict:
    """Runs a read-only mode of the native guidance command and returns its JSON."""
    command = ["bun", "--conditions=browser", "run", str(NATIVE / "guidance.ts"), *args]
    result = subprocess.run(command, cwd=REPO, capture_output=True, text=True, check=False)
    if result.returncode:
        raise EvalsError(f"guidance.ts {' '.join(args)} failed: {result.stderr.strip()[-500:]}")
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


def _resolve(ref: str, settings: Mapping[str, str]) -> JSON:
    """Pins a side to a commit with its settings, or to the matching treatments of a replayed campaign."""
    unknown = sorted(set(settings) - SETTINGS)
    if unknown:
        raise EvalsError(f"unknown guidance settings: {', '.join(unknown)}; use {', '.join(sorted(SETTINGS))}")
    revision = _revision(ref)
    if "replay" not in settings:
        if "rubric" in settings:
            raise EvalsError("rubric=current applies only to a replay")
        profile = settings.get("auth_profile") or os.environ.get("FLYWHEEL_AUTH_PROFILE")
        if not settings.get("model") or not profile:
            raise EvalsError(
                "a live guidance run requires --set model=ID and --set auth_profile=ID or FLYWHEEL_AUTH_PROFILE"
            )
        return {
            "auth_profile": profile,
            "effort": settings.get("effort", "high"),
            "model": settings["model"],
            "revision": revision,
        }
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


def _bind(
    campaign: Path, cases: Sequence[Case], treatments: Mapping[Arm, Treatment], repeats: int, *, live: bool
) -> None:
    """Refuses a campaign whose treatments, cells, or case identities do not match the planned trials.

    A live campaign must hold exactly the planned cases and repeats, because a native resume runs what it recorded. A
    replay may hold more. A case whose recorded identity differs from the planned one is accepted only in a replay
    with ``rubric=current``.
    """
    manifest = _evidence(campaign)["manifest"]
    recorded = {treatment["id"]: treatment for treatment in manifest["treatments"]}
    for arm, native_id in NATIVE_IDS.items():
        treatment, identity = recorded.get(native_id), _fields(treatments[arm].identity)
        if treatment is None or treatment["revision"] != identity["revision"]:
            raise EvalsError(
                f"{arm} is {identity['revision'][:12]}, but native treatment {native_id} ran another revision"
            )
        for key, field in SHARED:
            wanted = identity.get(key, treatments[arm].settings.get(key))
            if wanted is not None and wanted != treatment[field]:
                raise EvalsError(
                    f"{arm} needs {key} {wanted}, but native treatment {native_id} ran {key} {treatment[field]}"
                )
    recorded_cases = {task["id"]: task["contentIdentity"] for task in manifest["tasks"]}
    if live and list(recorded_cases) != [case.id for case in cases]:
        raise EvalsError(f"native campaign {campaign} ran tasks {', '.join(recorded_cases)}, not the planned cases")
    for case in cases:
        if case.id not in recorded_cases:
            raise EvalsError(f"native campaign {campaign} has no task {case.id}")
    if repeats > manifest["repeats"] or (live and repeats != manifest["repeats"]):
        raise EvalsError(f"native campaign {campaign} repeat count is {manifest['repeats']}, not {repeats}")
    changed = [case.id for case in cases if recorded_cases[case.id] != _content(case)]
    if changed and (live or any(treatment.settings.get("rubric") != "current" for treatment in treatments.values())):
        raise EvalsError(
            f"the rubric or fixture of {', '.join(changed)} changed after the native campaign ran; add --set "
            "rubric=current to score it with the current rubric as exploratory evidence"
        )


class _Campaign:
    """The native campaign that this process's trials read; ``prepare`` binds it before any trial runs."""

    def __init__(self) -> None:
        self.path: Path | None = None

    def prepare(self, run_dir: Path, cases: Sequence[Case], treatments: Mapping[Arm, Treatment], repeats: int) -> None:
        """Runs or resumes the live native campaign, or binds the replayed one, and refuses a mismatch."""
        identities = {arm: _fields(treatment.identity) for arm, treatment in treatments.items()}
        replays = {identity.get("replay") for identity in identities.values()}
        if len(replays) != 1:
            raise EvalsError("both sides must replay the same native campaign, or both must run live")
        [replay] = replays
        campaign = Path(replay) if replay else run_dir / "native"
        if not replay:
            resume = (campaign / "campaign.json").is_file()
            if resume:
                _bind(campaign, cases, treatments, repeats, live=True)
            _run_native(campaign, cases, identities, repeats, resume=resume)
        _bind(campaign, cases, treatments, repeats, live=not replay)
        self.path = campaign

    async def run(self, trial: Trial) -> Observation:
        """Returns the saved result of the trial's native cell, with its accounting and wall time."""
        if self.path is None:
            raise RuntimeError("the guidance suite reads a native campaign that prepare has not bound")
        evidence = _evidence(self.path)
        cell = {"treatment": NATIVE_IDS[trial.arm], "task": trial.case.id, "repeat": trial.repeat - 1}
        record = _record(evidence, cell)
        requests = record["requests"] or {}
        task = next(task for task in evidence["manifest"]["tasks"] if task["id"] == trial.case.id)
        return Observation(
            data={
                "campaign": str(self.path),
                "identity": evidence["identity"],
                "cell": cell,
                "attempt": record["attemptId"],
                "artifacts": record["artifacts"],
                "case_identity": task["contentIdentity"],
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
        )


def _run_native(
    campaign: Path, cases: Sequence[Case], identities: Mapping[Arm, dict], repeats: int, *, resume: bool
) -> None:
    """Runs a new native campaign, or resumes it, in rotated order on one model, effort, and auth profile."""
    differ = [key for key, _ in SHARED if len({identity[key] for identity in identities.values()}) > 1]
    if differ:
        raise EvalsError(f"the native guidance campaign runs both sides with one {', '.join(differ)}")
    if resume:
        args = ["--resume", str(campaign)]
    else:
        base, candidate = identities["baseline"], identities["candidate"]
        args = ["--model", base["model"], "--effort", base["effort"], "--auth-profile", base["auth_profile"]]
        args += ["--control", base["revision"], "--candidate", candidate["revision"], "--repeats", str(repeats)]
        args += ["--cases", ",".join(case.id for case in cases), "--results", str(campaign)]
    command = ["bun", "--conditions=browser", "run", str(NATIVE / "guidance.ts"), *args]
    code = subprocess.run(command, cwd=REPO, check=False).returncode
    if code:
        raise EvalsError(
            f"the native guidance campaign in {campaign} failed (exit {code}); `evals resume` continues it"
        )


def _content(case: Case) -> str:
    """Returns the native content identity of a planned case."""
    return str(_fields(case.input)["contentIdentity"])


def _grade(case: Case, observation: JSON, _artifacts: Path) -> dict[str, float | None]:
    """Scores the observed cell's retained evidence again with the native scorer and maps it to metrics.

    ``passed`` is 1 when the cell's change resolves acceptance, its run completed, and every native process check
    that applies passed; 0 when any of them failed; unknown when the process or acceptance evidence is unavailable,
    or when the case's rubric or fixture changed after the cell ran. Usage is what the trial observed.
    """
    data = _fields(observation)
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
    acceptance, measures = record["acceptance"], data["measures"]
    exploratory = data["case_identity"] != _content(case)
    passed = None
    if checks is not None and acceptance is not None and not exploratory:
        passed = float(acceptance["resolved"] and measures["outcome"] == "complete" and all(applicable))
    return values | {
        "passed": passed,
        "process_pass_rate": fmean(applicable) if applicable else None,
        "evidence_unavailable": float(checks is None),
        "checks_not_applicable": None if checks is None else float(statuses.count("not-applicable")),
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
    for path in (Path(__file__), NATIVE / "guidance-score.ts", NATIVE / "guidance-report.ts", NATIVE / "acceptance.ts")
)
_campaign = _Campaign()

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
    run=_campaign.run,
    grader=Grader(
        version=f"1-{hashlib.sha256(_SCORER).hexdigest()[:12]}",
        metrics=[
            Metric("passed", "higher"),
            Metric("process_pass_rate", "descriptive"),
            *(Metric(check, "higher") for check in CHECKS),
            Metric("evidence_unavailable", "lower"),
            Metric("checks_not_applicable", "descriptive"),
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
    local_only=True,
    max_concurrency=1,
    prepare=_campaign.prepare,
)
