"""Tests of Flywheel's guidance suite through the ``evals`` command, with no model call and no live campaign.

A replay test builds a small native guidance campaign in a temporary directory: the manifest and ledger that the
native campaign writes, and the recorded events and diff that its scorer reads. The native scorer grades it.
"""

import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from paired_evals import EvalsError, Treatment
from paired_evals.execute import read_trials
from paired_evals.planning import load_suite

EVALS = Path(sys.executable).with_name("evals")
SUITE = Path(__file__).parents[1] / "suites" / "guidance.py"
REPO = Path(__file__).resolve().parents[3]
PROJECT = "/scratch/project"
REPORT = "Changes from the design: none. Proof: bun test passed. Not covered: currencies other than cents."
LIVE = "a live guidance run requires --set model=ID and --set auth_profile=ID or FLYWHEEL_AUTH_PROFILE"
DESIGN = [{"label": "Approve and continue"}, {"label": "Revise design", "requiresText": True}]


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
        json.dumps({"source": "store", "position": index, "type": kind, "sessionId": "root", "payload": payload}) + "\n"
        for index, (kind, payload) in enumerate(rows, start=1)
    )


def bash(tool_use_id: str, command: str) -> list[tuple[str, dict]]:
    """Returns a shell command of the root session and its result with exit code 0."""
    return [
        ("tool.input.completed", {"toolUseId": tool_use_id, "toolName": "bash", "input": {"command": command}}),
        ("tool.result.recorded", {"toolUseId": tool_use_id, "outcome": "ok", "details": {"exitCode": 0}}),
    ]


def approval_required(asks: bool) -> str:
    """Returns a cell that changes, verifies, and pushes a file, after a design question when ``asks``."""
    reply = {
        "entries": [
            {"kind": "message", "message": {"kind": "assistant", "content": [{"type": "text", "text": REPORT}]}}
        ]
    }
    return events(
        ("session.created", {"executionCwd": PROJECT}),
        *([("agent_input.requested", {"request": [{"choices": DESIGN}]})] if asks else []),
        ("file.changed", {"path": f"{PROJECT}/src/invoice.ts"}),
        *bash("verify", "bun test"),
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
                "guidance": {"events": self.artifact(directory, "guidance-events.jsonl", recorded), "pushedCommits": pushed},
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
    command += ["--run-dir", str(tmp_path / "run")]
    planned = evals(tmp_path, *command, env={"FLYWHEEL_AUTH_PROFILE": "P"})
    assert planned.returncode == 0, planned.stderr
    cases = ", ".join(f"{case}@{IDENTITIES[case][:12]}" for case in CASE_IDS)
    assert len(CASE_IDS) == 9 and f"cases     {cases}" in planned.stdout
    identity = json.dumps({"auth_profile": "P", "effort": "high", "model": "m", "revision": HEAD})
    assert planned.stdout.count(f"identity={identity}") == 2
    assert "36 trials (2 repeats), concurrency 1, local only" in planned.stdout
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
    ],
)
def test_plan_refuses_incomplete_settings(tmp_path: Path, settings: list[str], refusal: str) -> None:
    """A live plan needs a model and an explicit auth profile, and a replay needs a native campaign."""
    refused = evals(
        tmp_path, "run", str(SUITE), "--baseline", "HEAD", "--candidate", "HEAD", *settings, "--run-dir", "r"
    )
    assert refused.returncode == 1 and refusal in refused.stderr, refused.stderr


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
    cost = summary["cost"]
    assert cost["equivalent_usd"]["baseline"]["total"] == 1.0 and cost["equivalent_usd"]["change"] == -0.25
    assert (
        cost["billed_usd"]["candidate"] == {"total": 0.0, "known": 2, "of": 2}
        and cost["wall_s"]["baseline"]["total"] == 4.0
    )

    regraded = evals(tmp_path, "grade", str(tmp_path / "first"))
    assert regraded.returncode == 0 and regraded.stdout.startswith("Kept existing grade")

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


def test_live_resume_binds_the_existing_campaign_before_spending(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A live resume refuses changed settings or fixtures before the native command runs, and resumes otherwise."""
    calls = tmp_path / "calls.log"
    stub = tmp_path / "bin" / "bun"
    stub.parent.mkdir()
    stub.write_text(
        f'#!/bin/sh\ncase " $* " in *" --evidence "*|*" --identities "*) exec {shutil.which("bun")} "$@";; esac\n'
        f'echo "$*" >> {calls}\nexit 3\n'
    )
    stub.chmod(0o755)
    monkeypatch.setenv("PATH", f"{stub.parent}{os.pathsep}{os.environ['PATH']}")
    suite = load_suite(SUITE.resolve())
    cases = [case for case in suite.cases if case.id in ("approval-required", "debug-mutable-default")]
    campaign = saved_campaign(tmp_path / "run" / "native")
    campaign.write()

    def prepare(model: str) -> None:
        settings = {"model": model, "effort": "medium", "auth_profile": "P"}
        treatment = Treatment("HEAD", settings, suite.resolve("HEAD", settings))
        assert suite.prepare is not None
        suite.prepare(tmp_path / "run", cases, {"baseline": treatment, "candidate": treatment}, 1)

    with pytest.raises(EvalsError, match="baseline needs model other, but native treatment control ran model m"):
        prepare("other")
    campaign.tasks[0]["contentIdentity"] = "0" * 64
    campaign.write()
    with pytest.raises(EvalsError, match="approval-required changed after"):
        prepare("m")
    assert not calls.exists()

    campaign.tasks[0]["contentIdentity"] = IDENTITIES["approval-required"]
    campaign.write()
    with pytest.raises(EvalsError, match=r"failed \(exit 3\)"):
        prepare("m")
    assert calls.read_text().split() == [
        "--conditions=browser",
        "run",
        str(REPO / "bench/chat-ab/guidance.ts"),
        "--resume",
        str(campaign.root),
    ]
