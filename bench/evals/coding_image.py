"""Build a coding worker from pinned treatments and local task inputs."""

import argparse
import hashlib
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory
from typing import TypedDict

HERE = Path(__file__).resolve().parent
_IMAGE = run_path(str(HERE / "guidance_image.py"))
HARNESS_CODE = (
    *_IMAGE["WORKER_CODE"],
    "bench/evals/suites/coding.py",
    "bench/evals/suites/coding_worker.py",
    "bench/evals/suites/flywheel_report.py",
    "bench/evals/suites/worker_support.py",
    "bench/evals/coding_image.py",
    "bench/evals/coding_cases.json",
    "bench/evals/Dockerfile.coding",
)
IMAGE_ARGS = {
    "DASEL_IMAGE": "dasel-html-document-format",
    "SCC_IMAGE": "scc-bounded-memory-spilling",
    "TEXTUAL_IMAGE": "textual-kitty-key-phases",
}


class _CasePin(TypedDict):
    package: str
    image: str
    files: dict[str, str]


def controller_identity() -> str:
    """Identify the controller inputs the coding image builder will stage."""
    return _IMAGE["controller_digest"](HARNESS_CODE, _IMAGE["WORKER_DATA"])


def prompt_identity(revision: str, sha256: str) -> dict:
    """Bind a coding plan to the same delta validation as the image build."""
    return _IMAGE["prompt_identity"](revision, sha256)


def coding_image_tag(revisions: list[str], controller: str, prompt_delta: str | None = None) -> str:
    """Return the default tag from the inputs already pinned by a coding plan."""
    return f"flywheel-coding:{_IMAGE['worker_image_digest'](revisions, controller, prompt_delta)}"


def _stage_case(slug: str, pin: _CasePin, task_dir: Path, context: Path | None) -> None:
    package_id = pin["package"]
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", package_id):
        raise ValueError(f"{slug}: invalid package pin")
    package = task_dir / slug / package_id.removeprefix("sha256:")
    for name, expected in pin["files"].items():
        path = package / name
        if not path.is_relative_to(package) or path.resolve() != path or not path.is_file():
            raise ValueError(f"{slug}: expected a regular file at {name} in {package}")
        content = path.read_bytes()
        if hashlib.sha256(content).hexdigest() != expected:
            raise ValueError(f"{slug}: hash mismatch for {name}")
        if context and (name == "instruction.md" or name.startswith("tests/")):
            target = context / "cases" / slug / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)


def _prepare(
    revisions: list[str], task_dir: Path, context: Path | None, prompt_delta: str | None = None
) -> tuple[str, list[str]]:
    digest = _IMAGE["prepare_worker_sources"](revisions, context, HARNESS_CODE, _IMAGE["WORKER_DATA"], prompt_delta)
    recipe = context / "controller/bench/evals" if context else HERE
    cases: dict[str, _CasePin] = json.loads((recipe / "coding_cases.json").read_bytes())
    build_args = []
    for arg, slug in IMAGE_ARGS.items():
        pin = cases[slug]
        image = pin["image"]
        if not re.fullmatch(r"public\.ecr\.aws/d3j8x8q7/swe-bench-202605@sha256:[0-9a-f]{64}", image):
            raise ValueError(f"{slug}: expected a digest-pinned task image")
        _stage_case(slug, pin, task_dir, context)
        build_args.extend(["--build-arg", f"{arg}={image}"])
    if context:
        shutil.copyfile(recipe / "Dockerfile.coding", context / "Dockerfile")
    return f"flywheel-coding:{digest}", build_args


def main() -> None:
    """Build a Linux amd64 image, or validate its inputs and print its tag without Docker."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--revision", action="append", type=_IMAGE["pinned_revision"], required=True)
    parser.add_argument("--task-dir", type=Path, required=True, help="root containing <case>/<package SHA>/")
    parser.add_argument("--tag")
    parser.add_argument("--prompt-delta", help="SHA-256 of FLYWHEEL_PROMPT_TREATMENT_FILE")
    parser.add_argument("--print-tag", action="store_true")
    args = parser.parse_args()
    revisions = sorted(set(args.revision))
    if len(revisions) > 2:
        parser.error("supply at most two treatment revisions")
    task_dir = args.task_dir.resolve()
    try:
        if args.print_tag:
            default, _ = _prepare(revisions, task_dir, None, args.prompt_delta)
            tag = args.tag or default
        else:
            with TemporaryDirectory() as temp:
                default, build_args = _prepare(revisions, task_dir, Path(temp), args.prompt_delta)
                tag = args.tag or default
                subprocess.run(
                    ["docker", "build", "--platform", "linux/amd64", *build_args, "--tag", tag, temp],
                    check=True,
                    stdout=sys.stderr,
                )
    except _IMAGE["PromptImageError"] as error:
        parser.error(str(error))
    sys.stdout.write(tag + "\n")


if __name__ == "__main__":
    main()
