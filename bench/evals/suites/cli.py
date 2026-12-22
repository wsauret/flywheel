"""Flywheel's controller entry point, including comparison of saved legacy prompt panels."""

from collections.abc import Mapping
from pathlib import Path
from runpy import run_path
from typing import TYPE_CHECKING

from paired_evals.cli import main

if TYPE_CHECKING:
    from paired_evals.execute import TrialRow
    from paired_evals.planning import Plan


def _legacy_gate(root: Path, plan: "Plan", rows: "Mapping[str, TrialRow]") -> dict[str, str] | None:
    if plan["suite"]["name"] not in ("flywheel-coding", "flywheel-guidance"):
        return None
    report = run_path(str(Path(__file__).with_name("flywheel_report.py")))
    return report["comparison_gate"](root, plan, rows)


if __name__ == "__main__":
    raise SystemExit(main(legacy_gate=_legacy_gate))
