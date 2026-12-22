"""Publish a suite's private agent report without changing its grade."""

import json
from pathlib import Path
from tempfile import TemporaryDirectory

from paired_evals import EvalsError, ReportCallback
from paired_evals.compare import Report
from paired_evals.execute import artifact_digest
from paired_evals.grading import GradedRun


def publish_report(run_dir: Path, reporter: ReportCallback, graded: GradedRun, comparison: Report) -> Path:
    """Stage a report in the private run directory and return its published index path.

    Each grade can have multiple report snapshots, for example when a retry adds failure history but no
    observations. Identical outputs reuse the same path. No path points at an incomplete publication.

    Raises:
        Exception: The reporter failed, the output is invalid, or the report could not be published.
    """
    folder = run_dir / "reports"
    if folder.is_symlink():
        raise EvalsError("unsafe report directory")
    folder.mkdir(mode=0o700, exist_ok=True)
    with TemporaryDirectory(prefix=".stage-", dir=folder) as staging:
        output = Path(staging) / "report"
        output.mkdir(mode=0o700)
        reporter(run_dir, comparison, graded.slots.clean, graded.grade, output)
        fingerprint = artifact_digest(output)
        index = output / "index.json"
        if not index.is_file() or not isinstance(json.loads(index.read_text(encoding="utf-8")), dict):
            raise EvalsError("report must contain an index.json object")
        if any(path.is_file() and path.suffix not in (".json", ".jsonl") for path in output.rglob("*")):
            raise EvalsError("report may only contain JSON or JSONL files")
        published = folder / f"{graded.path.stem}-{fingerprint}"
        if published.exists():
            if artifact_digest(published) != fingerprint:
                raise EvalsError("published report contents changed")
        else:
            output.rename(published)
        return published / index.name
