"""A tiny suite for the command tests.

It multiplies a number by the treatment setting ``m`` and reads its cases, failures, and grader from the
``config.json`` file next to it. It appends each trial key to ``calls.log`` next to it, so a test can tell which
trials ran.
"""

import json
import os
from collections.abc import Mapping, Sequence
from dataclasses import replace
from pathlib import Path

from paired_evals import (
    JSON,
    Arm,
    Case,
    Grader,
    Metric,
    Observation,
    Suite,
    Throttled,
    Treatment,
    Trial,
    immutable_reference,
)
from paired_evals.compare import Report
from paired_evals.execute import TrialRow
from paired_evals.grading import Grade
from paired_evals.planning import load_suite

HERE = Path(__file__).parent
CONFIG = json.loads((HERE / "config.json").read_text())


def number(value: JSON, field: str) -> int:
    """Returns one integer field of a JSON object."""
    assert isinstance(value, dict)
    found = value[field]
    assert isinstance(found, int)
    return found


async def run(trial: Trial) -> Observation:
    """Multiplies the case's number, unless the config makes this trial fail."""
    key = f"{trial.case.id}:{trial.arm}:{trial.repeat}"
    with (HERE / "calls.log").open("a") as calls:
        calls.write(key + "\n")
    output = number(trial.case.input, "x") * int(trial.treatment.settings["m"])
    if key in CONFIG.get("fail", []):
        (trial.artifacts / "trial.json").write_text(json.dumps({"output": output}))
        raise RuntimeError("injected infrastructure failure")
    refusals = CONFIG.get("refusals", {}).get(key, [])
    if refusals:
        attempt = (HERE / "calls.log").read_text().splitlines().count(key)
        if attempt <= len(refusals):
            (trial.artifacts / "diagnostic.txt").write_text("refused")
            raise Throttled(**refusals[attempt - 1])
    if key in CONFIG.get("product_fail", []):
        output = 0
    (trial.artifacts / "output.txt").write_text(str(output))
    return Observation(data={"output": output}, billed_usd=0.0, equivalent_usd=None if trial.case.id == "c" else 0.25)


def grade(case: Case, observation: JSON, artifacts: Path) -> dict[str, float | None]:
    """Scores the output against the expected number; ``bonus`` is unknown for odd inputs."""
    if CONFIG.get("broken") == case.id:
        raise ValueError("this grader cannot read the case")
    output = number(observation, "output")
    assert (artifacts / "output.txt").read_text() == str(output)
    miss = abs(output - number(case.input, "expected"))
    return {
        "correct": float(miss <= CONFIG["tolerance"]),
        "miss": float(miss),
        "bonus": None if number(case.input, "x") % 2 else 1.0,
    }


def validate(treatments: Mapping[Arm, Treatment], cloud: bool) -> None:
    """Allow only the configured execution mode for this pair."""
    if "cloud" in CONFIG and cloud != CONFIG["cloud"]:
        raise ValueError(f"mode refused for {treatments['candidate'].identity}")


def setup(
    root: Path,
    cases: Sequence[Case],
    treatments: Mapping[Arm, Treatment],
    repeats: int,
    cloud: bool,
    pending: frozenset[Arm],
) -> None:
    """Record preparation separately from trial execution."""
    with (root / "setup.log").open("a") as log:
        identities = ",".join(str(treatments[arm].identity) for arm in sorted(treatments))
        log.write(f"{','.join(case.id for case in cases)} {identities} {repeats} {cloud}\n")
    with (root / "pending.log").open("a") as log:
        log.write(",".join(sorted(pending)) + "\n")


def report(run_dir: Path, comparison: Report, rows: Mapping[str, TrialRow], grade: Grade, output: Path) -> None:
    """Write private fixture evidence, without copying the comparison or grader's raw errors."""
    (output / "details").mkdir()
    failures = sorted(comparison["coverage"]["failed"])
    for key in failures:
        case, arm, repeat = key.split(":")
        (output / "details" / f"{case}-{arm}-{repeat}.json").write_text(json.dumps({"key": key}))
    (output / "index.json").write_text(
        json.dumps(
            {
                "schema": 1,
                "run": run_dir.name,
                "verdict": comparison["verdict"],
                "grader": grade["grader"]["version"],
                "observations": grade["observations"],
                "graded": sorted(grade["trials"]),
                "ungraded": sorted(comparison["coverage"]["ungraded"]),
                "failed": failures,
                "history": [
                    {
                        key: "fixture_error" if "injected infrastructure failure" in error else "unknown"
                        for key, error in attempt.get("failure_reasons", {}).items()
                    }
                    for attempt in comparison["attempts"]
                ],
                "measured": {
                    key: {"identity": row.identity, "record": row.record, "refusals": row.refusals}
                    for key, row in rows.items()
                    if row.record is not None
                },
            },
            sort_keys=True,
        )
    )
    if CONFIG.get("report_mode") == "fail":
        raise ValueError("sensitive reporter error text")


suite = Suite(
    name="tiny",
    version=CONFIG["version"],
    cases=[Case(id=case["id"], version=case["version"], input=case["input"]) for case in CONFIG["cases"]],
    run=run,
    resolve=immutable_reference,
    grader=Grader(
        version=CONFIG["grader"],
        metrics=[Metric("correct", "higher"), Metric("miss", "lower"), Metric("bonus", "descriptive")],
        primary=CONFIG.get("primary", "correct"),
        grade=grade,
    ),
    local_only=CONFIG.get("serial", False),
    max_concurrency=1 if CONFIG.get("serial") else None,
    capacity_key=lambda treatment: treatment.settings.get("account", "shared"),
    validate_plan=validate,
    setup=setup,
)

if CONFIG.get("report_mode"):
    suite = replace(suite, report=report)


class PreparedRunner:
    """A local runner that can only execute on the object prepared for this invocation."""

    def __init__(self) -> None:
        """Start without a credential."""
        self.credential: str | None = None

    def setup(
        self,
        root: Path,
        cases: Sequence[Case],
        treatments: Mapping[Arm, Treatment],
        repeats: int,
        cloud: bool,
        pending: frozenset[Arm],
    ) -> None:
        """Capture a synthetic credential. Evict the import cache to require explicit instance ownership."""
        self.credential = os.environ["FIXTURE_CREDENTIAL"]
        setup(root, cases, treatments, repeats, cloud, pending)
        load_suite.cache_clear()

    async def run(self, trial: Trial) -> Observation:
        """Reject an unprepared instance or one left over from another invocation."""
        if self.credential != os.environ["FIXTURE_CREDENTIAL"]:
            raise RuntimeError("runner is not prepared")
        return await run(trial)


if CONFIG.get("prepared"):
    runner = PreparedRunner()
    suite = replace(suite, run=runner.run, setup=runner.setup)
