"""A tiny suite for the command tests.

It multiplies a number by the treatment setting ``m`` and reads its cases, failures, and grader from the
``config.json`` file next to it. It appends each trial key to ``calls.log`` next to it, so a test can tell which
trials ran.
"""

import json
from pathlib import Path

from paired_evals import JSON, Case, Grader, Metric, Observation, Suite, Trial, immutable_reference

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
    if key in CONFIG.get("fail", []):
        raise RuntimeError("injected infrastructure failure")
    output = number(trial.case.input, "x") * int(trial.treatment.settings["m"])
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
)
