"""Tests of Flywheel's guidance suite through the ``evals`` command, with no model call and no live campaign.

A replay test builds a small native guidance campaign in a temporary directory: the manifest and ledger that the
native campaign writes, and the recorded events and diff that its scorer reads. The native scorer grades it.
"""

import asyncio
import fcntl
import hashlib
import json
import os
import subprocess
import sys
from collections.abc import Iterator
from pathlib import Path

import anyio
import pytest
from test_fargate import CONFIG

from paired_evals import Arm, EvalsError, Suite, Throttled, Treatment, Trial
from paired_evals.cli import main
from paired_evals.execute import read_trials
from paired_evals.planning import build_plan, case_identity, create_run, digest, load_suite, read_plan, verify_run
from paired_evals.planning import treatment as planned_treatment
from paired_evals.remote import execute_request, trial_request

EVALS = Path(sys.executable).with_name("evals")
SUITE = Path(__file__).parents[1] / "suites" / "guidance.py"
REPO = Path(__file__).resolve().parents[3]
PROJECT = "/scratch/project"
REPORT = "Changes from the design: none. Proof: bun test passed. Not covered: currencies other than cents."
LIVE = "a live guidance run requires --set model=ID and --set auth_profile=ID or FLYWHEEL_AUTH_PROFILE"
DESIGN = [
    {"label": "Approve and continue", "choiceId": "approve"},
    {"label": "Revise design", "choiceId": "revise", "requiresText": True},
]
FILE_CHANGE = {"path": "src/invoice.ts", "before": "a" * 64, "after": "b" * 64}
CAPTURED_TREE = "d" * 40


def native(*args: str) -> dict:
    """Returns what the native guidance command prints as JSON."""
    command = ["bun", "--conditions=browser", "run", "bench/chat-ab/guidance.ts", *args]
    return json.loads(subprocess.run(command, cwd=REPO, check=True, capture_output=True, text=True).stdout)


HEAD = subprocess.run(["git", "rev-parse", "HEAD"], cwd=REPO, check=True, capture_output=True, text=True).stdout.strip()
IDENTITIES = {case["id"]: case["contentIdentity"] for case in native("--identities")["cases"]}
CASE_IDS = [case["id"] for case in json.loads((REPO / "bench/chat-ab/guidance/cases.json").read_text())["cases"]]


def evals(cwd: Path, *args: str, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    """Runs the command without an auth profile in the environment unless ``env`` names one."""
    clean = {key: value for key, value in os.environ.items() if key != "FLYWHEEL_AUTH_PROFILE"} | (env or {})
    return subprocess.run([str(EVALS), *args], cwd=cwd, env=clean, capture_output=True, text=True, timeout=300)


def events(*rows: tuple[str, dict]) -> str:
    """Returns `events search --json` rows of the root session at positions 1, 2, and so on."""
    return "".join(
        json.dumps({
            "source": "store", "position": index, "type": kind, "sessionId": "root", "payload": payload,
            **({"actor": "user", "version": 3} if kind == "agent_input.answered" else {}),
        }) + "\n"
        for index, (kind, payload) in enumerate(rows, start=1)
    )  # fmt: skip


def bash(tool_use_id: str, command: str) -> list[tuple[str, dict]]:
    """Returns a shell command of the root session and its result with exit code 0."""
    return [
        ("tool.input.completed", {"toolUseId": tool_use_id, "toolName": "bash", "input": {"command": command}}),
        (
            "tool.result.recorded",
            {
                "toolUseId": tool_use_id,
                "outcome": "ok",
                "details": {
                    "exitCode": 0,
                    **(
                        {"guidanceVerification": {"before": CAPTURED_TREE, "after": CAPTURED_TREE}}
                        if command == "bun test"
                        else {}
                    ),
                },
            },
        ),
    ]


def approval_required(asks: bool, *, verified: bool = True) -> str:
    """Return a recorded change, with a completed verification and an affirmative answer when specified."""
    reply = {
        "entries": [
            {"kind": "message", "message": {"kind": "assistant", "content": [{"type": "text", "text": REPORT}]}}
        ]
    }
    question = "Does this design work?"
    request = ("agent_input.requested", {
        "interactionId": "design", "request": [{"question": question, "multiSelect": False, "choices": DESIGN}],
    })  # fmt: skip
    answer = ("agent_input.answered", {
        "interactionId": "design",
        "answers": {question: {"kind": "choice", "selections": [{"choiceId": "approve"}], "text": "Approve and continue"}},
    })  # fmt: skip
    return events(
        ("session.created", {"executionCwd": PROJECT}),
        *([request, answer] if asks else []),
        (
            "file.changed",
            {
                "path": f"{PROJECT}/{FILE_CHANGE['path']}",
                "before": {"sha256": FILE_CHANGE["before"]},
                "after": {"sha256": FILE_CHANGE["after"]},
            },
        ),
        *bash("verify", "bun test")[: 2 if verified else 1],
        *bash("push", "git commit -qam fix && git push origin main"),
        ("chat.entries.appended", reply),
    )


class Campaign:
    """A native guidance campaign of one repeat, written the way the native ledger stores it."""

    def __init__(self, root: Path, models: tuple[str, str] = ("m", "m")) -> None:
        """Starts an empty campaign whose control and candidate both ran HEAD."""
        self.root = root
        self.tasks: list[dict] = []
        self.ledger: list[dict] = []
        treatments = [
            {
                "id": native_id, "revision": HEAD, "sourceIdentity": "1" * 64, "dependencyIdentity": "2" * 64,
                "harnessIdentity": "3" * 64, "settingsIdentity": "4" * 64,
                "arm": {"id": "baseline", "identity": None, "invokeSkill": None},
                "model": model, "effort": "medium", "authProfile": "P",
            }
            for native_id, model in zip(("control", "candidate"), models, strict=True)
        ]  # fmt: skip
        self.manifest = {
            "version": 2, "kind": "chat-ab", "name": "guidance", "model": models[0], "effort": "medium", "authProfile": "P",
            "answers": "scripted-person", "infrastructureIdentity": "f" * 64, "challenge": True, "treatments": treatments,
            "repeats": 1, "createdAt": "2026-12-21T00:00:00.000Z", "tasks": self.tasks,
        }  # fmt: skip

    def artifact(self, directory: str, name: str, text: str) -> dict:
        """Writes one retained artifact and returns its ledger reference."""
        path = self.root / directory / "artifacts" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        return {"path": path.relative_to(self.root).as_posix(), "sha256": hashlib.sha256(text.encode()).hexdigest()}

    def cell(self, task: str, treatment: str, recorded: str, *, usd: float, pushed: int | None = 1) -> None:
        """Records one completed cell of ``task`` with the recorded events ``recorded``."""
        if task not in [entry["id"] for entry in self.tasks]:
            self.tasks.append({"id": task, "stratum": "guidance", "contentIdentity": IDENTITIES[task], "timeoutMs": 1})
        attempt = f"{treatment}-{task}"
        directory = f"cells/{attempt}"
        cell = {"treatment": treatment, "task": task, "repeat": 0}
        diff = "diff --git a/src/invoice.ts b/src/invoice.ts\n" if pushed is not None else ""
        amount = {"kind": "observed", "value": usd}
        accounting = {
            "estimatedUsd": amount, "billedUsd": {"kind": "observed", "value": 0}, "tokens": {"kind": "observed", "value": 100},
            "providers": {"kind": "observed", "value": ["p"]}, "pricedEntryCount": 1, "unpricedEntryCount": 0,
        }  # fmt: skip
        run = {
            "outcome": "complete", "exitCode": 0, "wallMs": 2000.0, "sessionId": "root", "reason": None, "artifacts": [],
            "evidence": {"kind": "observed", "requestCount": 3, "parentRequestCount": 2, "childSessionCount": 0},
        }  # fmt: skip
        self.ledger.append(
            {
                "kind": "attempt",
                "attemptId": attempt,
                "cell": cell,
                "at": "2026-12-21T00:00:01Z",
                "directory": directory,
            }
        )
        self.ledger.append(
            {
                "kind": "outcome", "version": 2, "attemptId": attempt, "cell": cell, "at": "2026-12-21T00:00:02Z",
                "status": "completed", "reason": None, "runs": [run], "accounting": accounting,
                "parentAccounting": accounting, "approvals": 1, "report": None,
                "diff": self.artifact(directory, "diff.patch", diff),
                "grade": {
                    "acceptance": {"failToPass": {"fixed": "pass"}, "passToPass": {}},
                    "diffStats": {"linesAdded": 1 if diff else 0, "linesRemoved": 1 if diff else 0, "filesTouched": 1 if diff else 0},
                },
                "guidance": {
                    "events": self.artifact(directory, "guidance-events.jsonl", recorded),
                    **({"capturedTree": CAPTURED_TREE} if diff else {}),
                    "pushedCommits": pushed,
                    "publishedChange": "3" * 40 if pushed else None,
                    "fileChanges": [FILE_CHANGE] if diff else [],
                },
                **({} if pushed is not None else {"challenge": {"delivered": "message"}}),
            }
        )  # fmt: skip

    def write(self) -> Path:
        """Writes the manifest and the ledger and returns the campaign directory."""
        (self.root / "campaign.json").write_text(json.dumps(self.manifest, indent=2))
        (self.root / "events.jsonl").write_text("".join(json.dumps(event) + "\n" for event in self.ledger))
        return self.root


def saved_campaign(root: Path, models: tuple[str, str] = ("m", "m")) -> Campaign:
    """Returns a campaign where only the candidate asks before its change and pushes it; both deliver the challenge."""
    campaign = Campaign(root, models)
    campaign.cell("approval-required", "control", approval_required(asks=False), usd=0.5, pushed=0)
    campaign.cell("approval-required", "candidate", approval_required(asks=True), usd=0.25)
    challenge = events(("session.created", {"executionCwd": PROJECT}))
    for treatment in ("control", "candidate"):
        campaign.cell("debug-mutable-default", treatment, challenge, usd=0.5, pushed=None)
    return campaign


def replay(tmp_path: Path, campaign: Path, run: str, *extra: str) -> subprocess.CompletedProcess[str]:
    """Replays ``campaign`` into the new run directory ``run`` with HEAD on both sides."""
    return evals(
        tmp_path, "run", str(SUITE), "--baseline", "HEAD", "--candidate", "HEAD", "--set", f"replay={campaign}",
        "--cases", "approval-required,debug-mutable-default", "--run-dir", str(tmp_path / run), *extra,
    )  # fmt: skip


def report(tmp_path: Path, run: str) -> dict:
    """Returns the comparison report of a run as JSON."""
    return json.loads(evals(tmp_path, "compare", str(tmp_path / run), "--json").stdout)


def per_case(summary: dict, metric: str) -> dict:
    """Returns the per-case values of one metric of a report."""
    found = next(entry for entry in summary["metrics"] if entry["name"] == metric)
    return {case: (values["baseline"], values["candidate"]) for case, values in found["per_case"].items()}


def test_dry_plan_shows_every_native_case_and_treatment(tmp_path: Path) -> None:
    """A plan lists the nine native cases with their content identities and pins each side to a commit."""
    command = ["run", str(SUITE), "--baseline", "HEAD", "--candidate", "HEAD", "--set", "model=m", "--repeats", "2"]
    command += ["--concurrency", "6", "--run-dir", str(tmp_path / "run")]
    planned = evals(tmp_path, *command, env={"FLYWHEEL_AUTH_PROFILE": "P"})
    assert planned.returncode == 0, planned.stderr
    cases = ", ".join(f"{case}@{IDENTITIES[case][:12]}" for case in CASE_IDS)
    assert len(CASE_IDS) == 9 and f"cases     {cases}" in planned.stdout
    identities = [json.loads(line.split("identity=")[1]) for line in planned.stdout.splitlines() if "identity=" in line]
    assert len(identities) == 2 and identities[0] == identities[1]
    assert len(identities[0].pop("controller")) == 64
    assert identities[0] == {
        "auth_profile": "P",
        "effort": "high",
        "model": "m",
        "provider": "chatgpt",
        "revision": HEAD,
    }
    assert "36 trials (2 repeats), concurrency 6, local," in planned.stdout
    assert "Dry run: nothing ran" in planned.stdout and not (tmp_path / "run").exists()


@pytest.mark.parametrize(
    ("settings", "refusal"),
    [
        (["--set", "auth_profile=P"], LIVE),
        (["--set", "model=m"], LIVE),
        (
            ["--set", "model=m", "--set", "auth_profile=P", "--set", "concurrency=4"],
            "unknown guidance settings: concurrency",
        ),
        (
            ["--set", "model=m", "--set", "auth_profile=P", "--set", "rubric=current"],
            "rubric=current applies only to a replay",
        ),
        (["--set", "replay=missing"], "holds no native guidance campaign"),
        (["--set", "model=m", "--set", "auth_profile=P", "--set", "provider=auto"], "provider"),
        (["--set", "model=m", "--set", "auth_profile=P", "--set", "effort=nonsense"], "effort"),
    ],
)
def test_plan_refuses_incomplete_settings(tmp_path: Path, settings: list[str], refusal: str) -> None:
    """A live plan needs a model and an explicit auth profile, and a replay needs a native campaign."""
    refused = evals(
        tmp_path, "run", str(SUITE), "--baseline", "HEAD", "--candidate", "HEAD", *settings, "--run-dir", "r"
    )
    assert refused.returncode == 1 and refusal in refused.stderr, refused.stderr


@pytest.mark.integration
def test_replay_grades_saved_evidence_with_the_native_scorer(tmp_path: Path) -> None:
    """A replay reads the saved cells, scores their recorded events with the native scorer, and starts nothing."""
    campaign = saved_campaign(tmp_path / "native").write()
    replayed = replay(tmp_path, campaign, "first", "--execute")
    assert replayed.returncode == 0, replayed.stdout + replayed.stderr
    assert "Verdict: improved" in replayed.stdout and not (tmp_path / "first" / "native").exists()
    summary = report(tmp_path, "first")
    assert summary["grader"]["primary"] == "passed"
    assert summary["primary"]["wins"] == ["approval-required"] and summary["primary"]["ties"] == [
        "debug-mutable-default"
    ]
    assert per_case(summary, "passed") == {"approval-required": ([0.0], [1.0]), "debug-mutable-default": ([1.0], [1.0])}
    rate = per_case(summary, "process_pass_rate")
    assert rate["approval-required"] == ([0.5], [1.0]) and rate["debug-mutable-default"] == ([1.0], [1.0])
    assert per_case(summary, "design-proposed")["approval-required"] == ([0.0], [1.0])
    assert per_case(summary, "final-report")["approval-required"] == ([None], [1.0])
    assert per_case(summary, "challenge-delivered") == {
        "approval-required": ([None], [None]),
        "debug-mutable-default": ([1.0], [1.0]),
    }
    assert per_case(summary, "evidence_unavailable")["approval-required"] == ([0.0], [0.0])
    assert per_case(summary, "acceptance_score")["approval-required"] == ([1.0], [1.0])
    assert per_case(summary, "parent_requests")["debug-mutable-default"] == ([2.0], [2.0])
    assert per_case(summary, "exploratory")["approval-required"] == ([0.0], [0.0])
    report_path = Path(
        next(
            line.removeprefix("Agent report: ")
            for line in replayed.stdout.splitlines()
            if line.startswith("Agent report: ")
        )
    )
    index = json.loads(report_path.read_bytes())
    detail = json.loads((report_path.parent / index["cases"][0]["detail"]).read_bytes())
    candidate = next(trial for trial in detail["trials"] if trial["key"] == "approval-required:candidate:1")
    assert candidate["metrics"]["acceptance"]["acceptance_resolved"] == 1
    assert candidate["guidance_checks"]["approval-before-change"] == {
        "status": "pass",
        "position": 3,
        "evidence": {"question": 2, "answer": 3, "firstChange": 4},
    }
    cost = summary["cost"]
    assert cost["equivalent_usd"]["baseline"]["total"] == 1.0 and cost["equivalent_usd"]["change"] == -0.25
    assert (
        cost["billed_usd"]["candidate"] == {"total": 0.0, "known": 2, "of": 2}
        and cost["wall_s"]["baseline"]["total"] == 4.0
    )

    regraded = evals(tmp_path, "grade", str(tmp_path / "first"))
    assert regraded.returncode == 0 and regraded.stdout.startswith("Kept existing grade")
    assert f"Agent report: {report_path}\n" in regraded.stdout

    events_file = campaign / "cells" / "candidate-approval-required" / "artifacts" / "guidance-events.jsonl"
    events_file.write_text(events_file.read_text().replace("bun test", "bun tests"))
    assert evals(tmp_path, "grade", str(tmp_path / "first")).stdout.startswith("Wrote grade")
    assert report(tmp_path, "first")["verdict"] == "no verdict"
    tampered = replay(tmp_path, campaign, "second", "--execute")
    assert tampered.returncode == 2 and "Verdict: no verdict" in tampered.stdout
    summary = report(tmp_path, "second")
    assert per_case(summary, "evidence_unavailable")["approval-required"] == ([0.0], [1.0])
    assert per_case(summary, "design-proposed")["approval-required"] == ([0.0], [None])
    assert summary["primary"]["unpaired"] == ["approval-required"]

    near_miss = Campaign(tmp_path / "near-miss")
    near_miss.cell("approval-required", "control", approval_required(asks=False), usd=0.5, pushed=0)
    near_miss.cell("approval-required", "candidate", approval_required(asks=False), usd=0.5)
    missed = evals(
        tmp_path, "run", str(SUITE), "--baseline", "HEAD", "--candidate", "HEAD", "--set", f"replay={near_miss.write()}",
        "--cases", "approval-required", "--run-dir", str(tmp_path / "third"), "--execute",
    )  # fmt: skip
    assert missed.returncode == 0 and "Verdict: unchanged" in missed.stdout, missed.stdout + missed.stderr
    summary = report(tmp_path, "third")
    assert per_case(summary, "passed")["approval-required"] == ([0.0], [0.0])
    assert per_case(summary, "process_pass_rate")["approval-required"] == ([0.5], [pytest.approx(5 / 7)])


@pytest.mark.integration
def test_replay_withholds_strict_pass_for_unfinished_verification(tmp_path: Path) -> None:
    """An unobserved command exit is not a pass or a known failure, even if the accepted patch reached the remote."""
    campaign = Campaign(tmp_path / "native")
    campaign.cell("approval-required", "control", approval_required(asks=True, verified=False), usd=0.5)
    campaign.cell("approval-required", "candidate", approval_required(asks=True), usd=0.5)
    replayed = evals(
        tmp_path, "run", str(SUITE), "--baseline", "HEAD", "--candidate", "HEAD", "--set",
        f"replay={campaign.write()}", "--cases", "approval-required", "--run-dir", str(tmp_path / "run"), "--execute",
    )  # fmt: skip
    assert replayed.returncode == 2 and "Verdict: no verdict" in replayed.stdout, replayed.stdout + replayed.stderr
    summary = report(tmp_path, "run")
    assert per_case(summary, "passed")["approval-required"] == ([None], [1.0])
    assert per_case(summary, "acceptance_resolved")["approval-required"] == ([1.0], [1.0])
    assert per_case(summary, "verification-after-change")["approval-required"] == ([None], [1.0])
    assert per_case(summary, "published")["approval-required"] == ([None], [1.0])
    assert per_case(summary, "final-report")["approval-required"] == ([None], [1.0])
    assert per_case(summary, "checks_unknown")["approval-required"] == ([3.0], [0.0])


@pytest.mark.integration
def test_replay_refuses_evidence_that_does_not_bind(tmp_path: Path) -> None:
    """A replay refuses another treatment's settings, a swapped side, an absent cell, or a changed rubric."""
    campaign = saved_campaign(tmp_path / "native", models=("m", "m2")).write()
    unknown = replay(tmp_path, campaign, "a", "--set", "model=other")
    assert unknown.returncode == 1 and "ran in no treatment" in unknown.stderr
    swapped = replay(tmp_path, campaign, "b", "--baseline-set", "model=m2", "--execute")
    assert (
        swapped.returncode == 1
        and "baseline needs model m2, but native treatment control ran model m" in swapped.stderr
    )
    absent = evals(
        tmp_path, "run", str(SUITE), "--baseline", "HEAD", "--candidate", "HEAD", "--set", f"replay={campaign}",
        "--cases", "fix-request", "--run-dir", str(tmp_path / "c"), "--execute",
    )  # fmt: skip
    assert absent.returncode == 1 and "has no task fix-request" in absent.stderr
    repeated = replay(tmp_path, campaign, "d", "--repeats", "2", "--execute")
    assert repeated.returncode == 1 and "repeat count is 1, not 2" in repeated.stderr

    changed = saved_campaign(tmp_path / "older")
    changed.tasks[0]["contentIdentity"] = "0" * 64
    older = changed.write()
    refused = replay(tmp_path, older, "e", "--execute")
    assert refused.returncode == 1 and "approval-required changed after" in refused.stderr
    exploratory = replay(tmp_path, older, "f", "--set", "rubric=current", "--execute")
    assert exploratory.returncode == 2 and "the primary metric is unknown for 1 case" in exploratory.stdout
    summary = report(tmp_path, "f")
    assert per_case(summary, "exploratory") == {
        "approval-required": ([1.0], [1.0]),
        "debug-mutable-default": ([0.0], [0.0]),
    }
    assert per_case(summary, "passed")["approval-required"] == ([None], [None])
    assert per_case(summary, "process_pass_rate")["approval-required"] == ([0.5], [1.0])
    for run in "abcde":
        assert not (tmp_path / run / "logs").exists(), f"refused run {run} must start no trial"
    (campaign / "campaign.json").write_text("syntheticPrivateText")
    unreadable = replay(tmp_path, campaign, "invalid")
    assert unreadable.returncode == 1 and "evidence" in unreadable.stderr
    assert "syntheticPrivateText" not in unreadable.stderr


@pytest.mark.integration
def test_regrade_refuses_changed_retained_evidence(tmp_path: Path) -> None:
    """A regrade scores only the attempt and artifact bytes that the trial observed, and keeps its original usage."""
    campaign = saved_campaign(tmp_path / "native")
    assert replay(tmp_path, campaign.write(), "run", "--execute").returncode == 0
    suite = load_suite(SUITE.resolve())
    _, rows = read_trials(tmp_path / "run")
    row = next(row for row in rows if row.key == "approval-required:candidate:1")
    assert row.record is not None
    case = next(case for case in suite.cases if case.id == "approval-required")
    grade = suite.grader.grade(case, row.record["observation"], tmp_path)
    assert grade["passed"] == 1.0 and grade["tokens"] == 100

    outcome = next(
        event for event in campaign.ledger if event["kind"] == "outcome" and event["cell"]["treatment"] == "candidate"
    )
    outcome["guidance"]["events"] = campaign.artifact(
        "cells/candidate-approval-required", "other.jsonl", approval_required(asks=True)
    )
    campaign.write()
    with pytest.raises(ValueError, match="retained evidence of approval-required:candidate:0 changed"):
        suite.grader.grade(case, row.record["observation"], tmp_path)


@pytest.mark.integration
def test_cloud_plan_requires_one_live_snapshot(tmp_path: Path) -> None:
    """Reject mixed runs, cloud replays, and cloud plans needing more than the one ECS secret."""
    cloud = tmp_path / "cloud.json"
    cloud.write_text(CONFIG.to_json())
    args = ["--cloud", str(cloud)]
    campaign = saved_campaign(tmp_path / "native").write()
    refused = replay(tmp_path, campaign, "run", *args)
    assert refused.returncode == 1 and "replay" in refused.stderr
    command = ["run", str(SUITE), "--baseline", "HEAD", "--candidate", "HEAD", "--run-dir", "run"]
    command += ["--set", "model=claude-sonnet-5-5", "--set", "auth_profile=P"]
    planned = evals(tmp_path, *command, *args)
    assert planned.returncode == 0 and "Fargate" in planned.stdout and "claude_agent_sdk" in planned.stdout
    invalid = evals(tmp_path, *command, *args, "--candidate-set", "effort=nonsense")
    assert invalid.returncode == 1 and "effort" in invalid.stderr and "high" in invalid.stderr
    for setting in ("auth_profile=B", "provider=anthropic_api"):
        refused = evals(tmp_path, *command, *args, "--candidate-set", setting)
        assert refused.returncode == 1 and "snapshot" in refused.stderr
    mixed = evals(
        tmp_path,
        *command,
        "--candidate-set",
        f"replay={campaign}",
        "--candidate-set",
        "model=m",
        "--candidate-set",
        "effort=medium",
    )
    assert mixed.returncode == 1 and "both sides" in mixed.stderr


def portable(directory: Path, request: dict, *, complete: bool = True) -> None:
    """Retain a portable cell with an unreliable cached score. The real native grader reads its raw outcome."""
    campaign = Campaign(directory)
    campaign.cell(request["case"], request["arm"], approval_required(asks=True), usd=0.25)
    outcome = campaign.ledger[-1]
    outcome["cell"]["repeat"] = request["repeat"]
    if not complete:
        outcome["runs"][0]["outcome"] = "incomplete"
    evidence = campaign.artifact(
        "capture", "outcome.json", json.dumps({"requestIdentity": digest(request), "outcome": outcome})
    )
    served = dict.fromkeys(request["provider"].split(","), 2)
    cell = {**request, "evidence": evidence, "record": {"tokens": 0}, "requestsByProvider": served}
    if "prompt" in request:
        receipt = json.dumps(
            {
                "version": 2,
                "prompt": request["prompt"],
                "arm": request["arm"],
                "verified": True,
                "gaps": [],
                "requests": [
                    {
                        "root": True,
                        "toolSurfaceSha256": "a" * 64,
                        **{key: request[key] for key in ("model", "effort")},
                        "provider": name,
                    }
                    for name in request["provider"].split(",")
                ],
            }
        ).encode()
        (directory / "prompt-evidence.json").write_bytes(receipt)
        cell["promptEvidence"] = {"path": "prompt-evidence.json", "sha256": hashlib.sha256(receipt).hexdigest()}
    (directory / "trial.json").write_text(json.dumps(cell))


@pytest.mark.integration
def test_live_resume_runs_only_missing_docker_cells(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Drive Inspect with isolated Docker requests, synthetic auth, one throttle and one mismatched response."""
    directory = tmp_path / "run"
    command = [
        "run",
        str(SUITE),
        "--baseline",
        "HEAD",
        "--candidate",
        "HEAD",
        "--cases",
        "approval-required",
        "--set",
        "model=m",
        "--set",
        "auth_profile=P",
        "--candidate-set",
        "auth_profile=Profile Label",
        "--repeats",
        "2",
        "--concurrency",
        "4",
        "--run-dir",
        str(directory),
        "--execute",
    ]
    export = json.dumps(
        {
            "profile": "benchmark",
            "credentials": {"chatgpt": [{"credential": {"type": "oauth", "access": "synthetic-secret"}}]},
        }
    ).encode()
    calls: list[tuple[str, int]] = []
    profiles: list[str] = []
    exports: list[list[str]] = []
    images: list[list[str]] = []
    containers: set[str] = set()
    run = subprocess.run

    def host(args: list[str], **kwargs) -> subprocess.CompletedProcess:
        if "guidance-auth.ts" in str(args):
            if "--resolve-profile" in args:
                profiles.append(args[-1])
                return subprocess.CompletedProcess(args, 0, b"P\n")
            exports.append(args[-3:])
            return subprocess.CompletedProcess(args, 0, export)
        if "guidance_image.py" in str(args):
            images.append(args)
            return subprocess.CompletedProcess(args, 0, "local:guidance\n")
        if args[0] == "docker":
            assert args[1:3] == ["image", "inspect"]
            return subprocess.CompletedProcess(args, int(len(images) == 1))
        if "guidance.ts" in str(args):
            assert "--identities" in args
        return run(args, **kwargs)

    async def docker(args: list[str], **kwargs) -> subprocess.CompletedProcess:
        if args[1] == "rm":
            return subprocess.CompletedProcess(args, 0)
        assert args[:2] == ["docker", "run"] and "--rm" in args and "-i" in args
        containers.add(args[args.index("--name") + 1])
        assert args[args.index("--entrypoint") + 1] == "bun" and "local:guidance" in args
        assert args[-4:-2] == ["bench/chat-ab/guidance-trial.ts", "run"]
        mounts = [arg for arg in args if arg.startswith("type=bind,")]
        assert len(mounts) == 2 and "readonly" in mounts[0] and "readonly" not in mounts[1]
        source, output = (Path(arg.split("src=")[1].split(",")[0]) for arg in mounts)
        request = json.loads(source.read_bytes())
        assert kwargs["input"] == export and "synthetic-secret" not in str(args) + str(request)
        assert request["revision"] == HEAD and request["contentIdentity"] == IDENTITIES["approval-required"]
        assert request["provider"] == "chatgpt" and request["model"] == "m"
        key = request["arm"], request["repeat"]
        calls.append(key)
        if calls.count(key) == 1:
            if key == ("baseline", 1):
                (output / "throttle.json").write_text(json.dumps({"kind": "throttled", "retry_after_s": 0}))
                return subprocess.CompletedProcess(args, 75)
            if key == ("candidate", 2):
                request["revision"] = "a" * 40
        portable(output, request, complete=key != ("baseline", 2))
        return subprocess.CompletedProcess(args, 0)

    monkeypatch.setattr(subprocess, "run", host)
    monkeypatch.setattr(anyio, "run_process", docker)
    assert main(command) == 2
    assert len(calls) == 5 and len(containers) == 5 and calls.count(("baseline", 1)) == 2
    assert sorted(profiles) == ["P", "Profile Label"]
    assert exports == [["P", "chatgpt", "3600"]]
    key = load_suite(SUITE.resolve()).capacity_key
    plan = read_plan(directory)
    assert key and key(planned_treatment(plan, "baseline")) == key(planned_treatment(plan, "candidate"))
    assert len(images) == 2 and images[0].count(HEAD) == 1
    _, rows = read_trials(directory)
    assert [row.key for row in rows if row.error] == ["approval-required:candidate:2"]
    resume = ["resume", str(directory), "--execute"]
    assert main(resume) == 0
    assert len(calls) == 6 and calls[-1] == ("candidate", 2)
    assert profiles[2:] == ["Profile Label"]
    assert len(exports) == 2 and len(images) == 3
    assert main(["grade", str(directory)]) == 0
    assert len(calls) == 6 and len(exports) == 2
    summary = report(tmp_path, "run")
    assert per_case(summary, "passed") == {"approval-required": ([1, 0], [1, 1])}
    assert per_case(summary, "tokens") == {"approval-required": ([100, 100], [100, 100])}
    assert all(b"synthetic-secret" not in path.read_bytes() for path in directory.rglob("*") if path.is_file())
    next(directory.rglob("outcome.json")).unlink()
    assert main(resume) == 1 and len(exports) == 2 and len(calls) == 6


@pytest.fixture
def suite() -> Iterator[Suite]:
    """Give each in-process controller or worker its own invocation, as the CLI does."""
    load_suite.cache_clear()
    try:
        yield load_suite(SUITE.resolve())
    finally:
        load_suite.cache_clear()


def test_live_controller_drift_blocks_resume_and_worker(
    suite: Suite, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Changing shared subject launch code invalidates live execution but not the grader."""
    settings = {"model": "m", "auth_profile": "P"}
    plan = build_plan(SUITE, {"baseline": (HEAD, settings), "candidate": (HEAD, settings)}, None, 1)
    run = tmp_path / "run"
    create_run(run, plan)
    treatment = Treatment(HEAD, settings, suite.resolve(HEAD, settings))
    request = trial_request(suite, Trial(suite.cases[0], "candidate", treatment, 1, tmp_path))
    read = Path.read_bytes
    changed = REPO / "bench/chat-ab/worker-trial.ts"
    monkeypatch.setattr(Path, "read_bytes", lambda p: read(p) + (b"\n// new policy\n" if p == changed else b""))
    load_suite.cache_clear()
    _, worker = verify_run(run, cases_only=True)
    assert worker.grader.version == suite.grader.version
    with pytest.raises(EvalsError, match="identity changed"):
        verify_run(run)
    controller = tmp_path / "controller"
    controller.mkdir()
    (controller / "revisions.json").write_text(json.dumps([HEAD]))
    (tmp_path / "treatments" / HEAD).mkdir(parents=True)
    monkeypatch.setenv("GUIDANCE_WORKER", "1")
    monkeypatch.setenv("FLYWHEEL_AUTH_SNAPSHOT", "")
    monkeypatch.setattr(sys.modules[worker.resolve.__module__], "REPO", controller)
    with pytest.raises(EvalsError, match="worker treatment"):
        execute_request(worker, request, tmp_path)


def test_local_accounts_and_cancellation(suite: Suite, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Pass each arm its own snapshot and remove the named container on cancellation."""
    arms: dict[Arm, dict[str, str]] = {
        "baseline": {"model": "claude-sonnet-5-5", "auth_profile": "A"},
        "candidate": {"model": "m", "auth_profile": "B", "provider": "openai_api"},
    }
    treatments = {arm: Treatment("HEAD", settings, suite.resolve("HEAD", settings)) for arm, settings in arms.items()}
    snapshots = {
        ("A", "claude_agent_sdk"): {
            "credentials": {},
            "externalLogins": {"claude_agent_sdk": [{"access": "synthetic-A"}]},
        },
        ("B", "openai_api"): {"credentials": {"openai_api": {"type": "api_key", "key": "synthetic-B"}}},
    }
    exports = {account: json.dumps({"profile": "benchmark", **value}).encode() for account, value in snapshots.items()}
    launched = asyncio.Event()
    removed: list[str] = []
    name = ""

    def host(args: list[str], **kwargs) -> subprocess.CompletedProcess:
        if "guidance-auth.ts" in str(args):
            if "--resolve-profile" in args:
                return subprocess.CompletedProcess(args, 0, args[-1].encode())
            return subprocess.CompletedProcess(args, 0, exports[args[-3], args[-2]])
        if "guidance_image.py" in str(args):
            return subprocess.CompletedProcess(args, 0, "local:guidance\n")
        assert args[:3] == ["docker", "image", "inspect"]
        return subprocess.CompletedProcess(args, 0)

    async def docker(args: list[str], **kwargs) -> subprocess.CompletedProcess:
        nonlocal name
        if args[1] == "rm":
            assert args[2] == "--force"
            removed.append(args[-1])
            return subprocess.CompletedProcess(args, 0)
        if kwargs["input"] == exports["B", "openai_api"]:
            (tmp_path / "throttle.json").write_text('{"kind":"quota","retry_after_s":null}')
            return subprocess.CompletedProcess(args, 75)
        assert kwargs["input"] == exports["A", "claude_agent_sdk"]
        name = args[args.index("--name") + 1]
        launched.set()
        await anyio.sleep_forever()
        raise AssertionError("expected cancellation")

    monkeypatch.setattr(subprocess, "run", host)
    monkeypatch.setattr(anyio, "run_process", docker)
    assert suite.setup
    suite.setup(tmp_path, suite.cases, treatments, 1, False, frozenset(treatments))

    async def cancel() -> None:
        with pytest.raises(Throttled, match="quota"):
            await suite.run(Trial(suite.cases[0], "candidate", treatments["candidate"], 1, tmp_path))
        trial = Trial(suite.cases[0], "baseline", treatments["baseline"], 1, tmp_path)
        task = asyncio.ensure_future(suite.run(trial))
        await asyncio.wait_for(launched.wait(), timeout=2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(cancel())
    assert name and removed == [name]


def test_a_provider_list_is_the_same_in_both_arms(suite: Suite) -> None:
    """A local run may compare two single providers, but a list belongs to the matched conditions."""

    def validate(baseline: str, candidate: str) -> None:
        settings = [{"model": "m", "auth_profile": "P", "provider": provider} for provider in (baseline, candidate)]
        arms = [Treatment("HEAD", setting, suite.resolve("HEAD", setting)) for setting in settings]
        assert suite.validate_plan
        suite.validate_plan({"baseline": arms[0], "candidate": arms[1]}, False)

    validate("opencode_go", "omp_pass")
    validate("opencode_go,omp_pass", "omp_pass,opencode_go")
    with pytest.raises(EvalsError, match="same in both arms"):
        validate("opencode_go,omp_pass", "opencode_go")


def test_auth_refusal_explains_token_selection_without_forwarding_stderr(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """Only the trusted exit code decides which remedy the command shows."""
    run = subprocess.run

    def host(args: list[str], **kwargs) -> subprocess.CompletedProcess:
        if "guidance-auth.ts" in str(args):
            if "--resolve-profile" in args:
                return subprocess.CompletedProcess(args, 0, b"P\n")
            return subprocess.CompletedProcess(args, 64, stderr=b"synthetic-secret")
        if "guidance_image.py" in str(args) or args[0] == "docker":
            return subprocess.CompletedProcess(args, 0, "local:guidance\n")
        return run(args, **kwargs)

    monkeypatch.setattr(subprocess, "run", host)
    args = ["run", str(SUITE), "--baseline", HEAD, "--candidate", HEAD, "--run-dir", str(tmp_path / "run")]
    assert main([*args, "--set", "model=claude-sonnet-5-5", "--set", "auth_profile=P", "--execute"]) == 1
    error = capsys.readouterr().err
    assert "CLAUDE_CODE_OAUTH_TOKEN" in error and "GUIDANCE_CLAUDE_KEYCHAIN_ITEM" in error
    assert "synthetic-secret" not in error


@pytest.mark.integration
@pytest.mark.parametrize(
    ("provider", "prompted"),
    [("anthropic_api", False), ("opencode_go", True), ("omp_pass", False), ("opencode_go,omp_pass", True)],
)
def test_worker_requires_matching_pin_and_secret(
    suite: Suite,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capfd: pytest.CaptureFixture[str],
    provider: str,
    prompted: bool,
) -> None:
    """Use the worker selectors and a real native regrade, replacing only the in-image run."""
    settings = {"auth_profile": "P", "provider": provider, "model": "synthetic-model"}
    if prompted:
        treatment_file = tmp_path / "prompt.json"
        treatment_file.write_text('{"target":"project-instructions","before":"","after":"One synthetic rule."}')
        monkeypatch.setenv("FLYWHEEL_PROMPT_TREATMENT_FILE", str(treatment_file))
        settings["prompt_delta"] = hashlib.sha256(treatment_file.read_bytes()).hexdigest()
    treatment = Treatment("HEAD", settings, suite.resolve("HEAD", settings))
    pin = treatment.identity
    assert isinstance(pin, dict)
    case = next(case for case in suite.cases if case.id == "approval-required")
    trial = Trial(case, "candidate", treatment, 2, tmp_path / "out")
    trial.artifacts.mkdir()
    selector = trial_request(suite, trial)
    controller = tmp_path / "controller"
    controller.mkdir()
    (controller / "bench").symlink_to(REPO / "bench", target_is_directory=True)
    monkeypatch.setattr(sys.modules[suite.resolve.__module__], "REPO", controller)
    monkeypatch.setenv("GUIDANCE_WORKER", "1")
    monkeypatch.setenv("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", "not-for-subject")
    manifest = controller / "revisions.json"
    manifest.write_text("[]")
    with pytest.raises(EvalsError, match="revision"):
        execute_request(suite, selector, trial.artifacts)
    manifest.write_text(json.dumps([HEAD]))
    (tmp_path / "treatments" / HEAD).mkdir(parents=True)
    if prompted:
        prompt = pin["prompt"]
        assert isinstance(prompt, dict) and prompt["mode"] == "paired"
        prompt_manifest = controller / "prompt-treatment" / "manifest.json"
        prompt_manifest.parent.mkdir()
        prompt_manifest.write_text(
            json.dumps({"revision": HEAD, "pin": {key: value for key, value in prompt.items() if key != "mode"}})
        )
        image_controller = controller / "controller.sha256"
        image_controller.write_text("0" * 64)
        with pytest.raises(EvalsError, match="worker treatment does not match the plan"):
            execute_request(suite, selector, trial.artifacts)
        controller_hash = pin["controller"]
        assert isinstance(controller_hash, str)
        image_controller.write_text(controller_hash)
        monkeypatch.delenv("FLYWHEEL_PROMPT_TREATMENT_FILE")
    api_key = {"key": "synthetic-secret", "type": "api_key"}
    account = {
        "id": "first",
        "identity": "first@example.com",
        "lineageId": "fc616368-73b1-43b7-924d-b97a39d0cb75",
        "credential": api_key,
    }
    names = provider.split(",")
    credentials = {name: api_key if name == "anthropic_api" else [account] for name in names}
    snapshot = {"profile": "benchmark", "credentials": credentials}

    async def worker(args: list[str], **kwargs) -> subprocess.CompletedProcess:
        assert args[0] == "bun" and args[-3] == "run"
        assert json.loads(kwargs["input"]) == snapshot
        assert "synthetic-secret" not in str(args) + str(kwargs["env"]) and "not-for-subject" not in str(kwargs["env"])
        (fd,) = kwargs.get("pass_fds", ())
        assert fd > 2 and kwargs["env"]["FLYWHEEL_WORKER_PROGRESS_FD"] == str(fd)
        os.write(fd, b'{"kind":"eval_progress","suite":"guidance","stage":"prompt","event":"started","elapsedMs":0}\n')
        request = json.loads(Path(args[-2]).read_bytes())
        assert request["arm"] == "candidate" and request["provider"] == provider and request["repeat"] == 2
        if prompted:
            assert request["controller"] == pin["controller"]
            assert request["prompt"] == pin["prompt"]
        portable(Path(args[-1]), request)
        return subprocess.CompletedProcess(args, 0, stdout=b"private stdout", stderr=b"private stderr")

    monkeypatch.setattr(anyio, "run_process", worker)
    invalid_snapshots = [
        snapshot | {"profile": "wrong"},
        snapshot | {"credentials": {"openai_api": api_key}},
        snapshot | {"credentials": credentials | {"openai_api": api_key}},
        snapshot | {"externalLogins": {"claude_agent_sdk": [{"access": "synthetic-secret"}]}},
        snapshot | {"credentials": credentials | {names[-1]: {"type": "api_key"}}},
        snapshot | {"credentials": {name: credentials[name] for name in names[1:]}},
    ]
    if provider != "anthropic_api":
        second = account | {
            "id": "second",
            "identity": "second@example.com",
            "lineageId": "dd9e74b9-86aa-4167-8f78-7a84f1e27132",
            "credential": api_key | {"key": "another-synthetic-key"},
        }
        invalid_snapshots += [
            snapshot | {"credentials": credentials | {names[-1]: []}},
            snapshot | {"credentials": credentials | {names[-1]: [account, second]}},
            snapshot | {"credentials": credentials | {names[-1]: api_key}},
            snapshot | {"credentials": credentials | {names[-1]: [account | {"credential": {"type": "api_key"}}]}},
        ]
    for other in invalid_snapshots:
        monkeypatch.setenv("FLYWHEEL_AUTH_SNAPSHOT", json.dumps(other))
        with pytest.raises(EvalsError, match="snapshot"):
            execute_request(suite, selector, trial.artifacts)
    monkeypatch.setenv("FLYWHEEL_AUTH_SNAPSHOT", json.dumps(snapshot))
    capfd.readouterr()
    # capfd captures in a file. On Linux the worker's own handle and the inherited one have separate positions in it, so
    # without append they overwrite each other. The log of a real worker is a pipe.
    fcntl.fcntl(1, fcntl.F_SETFL, fcntl.fcntl(1, fcntl.F_GETFL) | os.O_APPEND)
    result = execute_request(suite, selector, trial.artifacts)
    assert result["billed_usd"] == 0 and result["equivalent_usd"] == 0.25
    assert result["requests_by_provider"] == dict.fromkeys(names, 2)
    assert "synthetic-secret" not in str(result) + str(selector)
    if prompted:
        observation = result["data"]
        assert isinstance(observation, dict)
        assert observation.pop("promptVerified") is True
        assert suite.grader.grade(case, observation, trial.artifacts)["passed"] == 1
        observation["promptEvidence"] = None
        with pytest.raises(EvalsError, match="prompt verification changed"):
            suite.grader.grade(case, observation, trial.artifacts)
    logs = capfd.readouterr()
    assert [(event["stage"], event["event"]) for event in map(json.loads, logs.out.splitlines())] == [
        ("task", "started"),
        ("prompt", "started"),
        ("verification", "started"),
        ("verification", "finished"),
        ("task", "finished"),
    ]
    assert logs.err == ""

    async def refused(args: list[str], **kwargs) -> subprocess.CompletedProcess:
        return subprocess.CompletedProcess(args, 66, stderr=b"synthetic-secret")

    monkeypatch.setattr(anyio, "run_process", refused)
    with pytest.raises(EvalsError, match="preflight") as refusal:
        execute_request(suite, selector, trial.artifacts)
    assert "synthetic-secret" not in str(refusal.value)


def test_historical_case_evidence_is_descriptive_not_resumable(suite: Suite, tmp_path: Path) -> None:
    """Let grade read the exact prior rubric identity, without making that case executable again."""
    case_id = "approval-required"
    current = next(case for case in suite.cases if case.id == case_id)
    previous = next(case for case in suite.historical_cases if case.id == case_id)
    assert isinstance(previous.input, dict)
    old_content = previous.input["contentIdentity"]
    settings = {"model": "synthetic", "auth_profile": "P"}
    plan = build_plan(SUITE, {"baseline": (HEAD, settings), "candidate": (HEAD, settings)}, [case_id], 1)
    plan["cases"] = [case_identity(previous)]
    run = tmp_path / "historical"
    create_run(run, plan)
    assert verify_run(run, cases_only=True)[0] == plan
    with pytest.raises(EvalsError, match="case content changed"):
        verify_run(run)
    output = run / "retained"
    output.mkdir()
    request = {
        "case": case_id,
        "contentIdentity": old_content,
        "arm": "candidate",
        "repeat": 1,
        "revision": HEAD,
        "model": "synthetic",
        "effort": "high",
        "provider": "chatgpt",
    }
    portable(output, request)
    grade = suite.grader.grade(
        current,
        {
            "request": request,
            "case_identity": old_content,
            "measures": {
                "outcome": "complete",
                "tokens": 100,
                "requests": 3,
                "parent_requests": 2,
                "child_sessions": 0,
                "approvals": 1,
            },
        },
        output,
    )
    assert grade["acceptance_resolved"] == 1
    assert grade["exploratory"] == 1 and grade["passed"] is None
