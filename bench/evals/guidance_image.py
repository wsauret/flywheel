"""Build a local guidance worker from the controller checkout and immutable treatment commits."""

import argparse
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
from pathlib import Path
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[2]
MANIFESTS = (
    "package.json",
    "bun.lock",
    "bunfig.toml",
    *(f"{p}/package.json" for p in ("relay", "vscode", "webview", "website")),
)
# Include the source entry's subprocesses and native assets, but never the tests or the benchmark answers.
SOURCE = (
    *MANIFESTS,
    "src",
    "scripts",
    "tsconfig.json",
    "assets",
    "bin",
    "webview",
    "third-party",
    "crates/ripgrep",
    "crates/tokenizer/tokenizer-prebuilt.json",
    "crates/tokenizer/flywheel-tokenizer.wasm.zst",
    "LICENSE",
    "THIRD-PARTY-NOTICES.md",
    "THIRD-PARTY-LICENSES.txt",
)
HARNESS_CODE = (
    ":(glob)bench/chat-ab/*.ts",
    ":(glob)bench/evals/src/**/*.py",
    ":(glob)bench/evals/suites/**/*.py",
    "bench/evals/guidance_image.py",
    "bench/evals/Dockerfile.guidance",
)
HARNESS_DATA = (
    "bench/chat-ab/guidance",
    "bench/chat-ab/tasks",
    "bench/shared/claude-setup-token.ts",
    "bench/shared/runtime.ts",
    "bench/shared/sum.ts",
    "bench/tasks/qualify.ts",
    "bench/evals/pyproject.toml",
    "bench/evals/uv.lock",
)


def _git(*args: str, cwd: Path = ROOT, data: bytes | None = None) -> bytes:
    # A private build context can be below the checkout. git apply would skip paths outside that subdirectory.
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_CEILING_DIRECTORIES=str(cwd.parent), GIT_NO_LAZY_FETCH="1", GIT_CONFIG_GLOBAL=os.devnull)
    return subprocess.run(
        ["git", "--no-replace-objects", *args], cwd=cwd, env=env, check=True, stdout=subprocess.PIPE, input=data
    ).stdout


def _revision(value: str) -> str:
    if not re.fullmatch("[0-9a-f]{40}", value):
        raise argparse.ArgumentTypeError("expected a full lowercase commit SHA")
    return value


def _archive(commit: str, paths: tuple[str, ...], destination: Path) -> None:
    # Use only paths present at this revision. Workspace files and native assets can change between versions.
    names = set(_git("ls-tree", "-rt", "--name-only", "-z", commit, "--", *paths).decode().split("\0"))
    selected = [name for name in paths if name in names]
    if "package.json" not in selected:
        raise ValueError(f"{commit} does not contain a Flywheel package")
    data = _git("archive", commit, "--", *selected)
    with tarfile.open(fileobj=io.BytesIO(data)) as archive:
        for entry in archive:
            if any(part.startswith(".") for part in Path(entry.name).parts):
                continue
            if not entry.isfile() and not entry.isdir():
                raise ValueError(f"Unexpected link or special file in {commit}: {entry.name}")
            archive.extract(entry, destination, filter="data")


def _fixtures(context: Path) -> None:
    controller = context / "controller"
    chat = controller / "bench/chat-ab"
    commits = set()
    for case in json.loads((chat / "guidance/cases.json").read_bytes())["cases"]:
        if case["kind"] != "challenge":
            continue
        task = chat / "tasks" / case["id"]
        sandbox = json.loads((task / "task.json").read_bytes())["sandbox"]
        if not sandbox.get("paths"):
            continue
        commit = _revision(sandbox["commit"])
        commits.add(commit)
        if sandbox.get("setup"):
            # One challenge adds a dependency in its sandbox patch. Warm the patched lock, not the base lock.
            setup = context / "fixtures" / case["id"]
            _archive(commit, MANIFESTS, setup)
            if patch := sandbox.get("patch"):
                _git("apply", "--no-index", *(f"--include={p}" for p in MANIFESTS), str(task / patch), cwd=setup)
    if commits:
        # git archive needs a complete tree. --no-walk omits every parent and its objects.
        _git("init", "-q", "--template=", cwd=controller)
        objects = _git("rev-list", "--objects", "--no-object-names", "--no-walk", *sorted(commits))
        _git("pack-objects", str(controller / ".git/objects/pack/pack"), data=objects)


def _prepare(revisions: list[str], context: Path | None) -> str:
    for revision in revisions:
        if _git("cat-file", "-t", revision).strip() != b"commit":
            raise ValueError(f"{revision} is not a commit")
    manifest = json.dumps(revisions).encode()
    digest = hashlib.sha256(manifest)
    tracked = _git("ls-files", "-z", "--", *SOURCE, *HARNESS_CODE, *HARNESS_DATA)
    additions = _git("ls-files", "-z", "--others", "--exclude-standard", "--", *HARNESS_CODE)
    for name in sorted((tracked + additions).decode().split("\0")):
        path = Path(name)
        if not name or any(p.startswith(".") for p in path.parts):
            continue
        source = ROOT / path
        if source.resolve() != source or not source.is_file():
            raise ValueError(f"Expected a regular controller file: {name}")
        content = source.read_bytes()
        mode = 0o755 if source.stat().st_mode & 0o111 else 0o644
        digest.update(f"{name}\0{mode}\0{len(content)}\0".encode())
        digest.update(content)
        if context:
            target = context / "controller" / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)
            target.chmod(mode)
    if context:
        controller = context / "controller"
        (controller / "revisions.json").write_bytes(manifest)
        shutil.copyfile(controller / "bench/evals/Dockerfile.guidance", context / "Dockerfile")
        for revision in revisions:
            _archive(revision, SOURCE, context / "treatments" / revision)
        _fixtures(context)
        # Keep the expensive Linux install layer independent of changes to the controller and the source.
        for root in (controller, *(context / "treatments" / r for r in revisions)):
            for name in (*MANIFESTS, "scripts/patch-deps.ts"):
                if not (root / name).exists():
                    continue
                target = context / "packages" / root.relative_to(context) / name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(root / name, target)
    return f"flywheel-guidance:{digest.hexdigest()}"


def main() -> None:
    """Print the tag of a local build, or compute it without Docker when passed --print-tag."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--revision", action="append", type=_revision, required=True)
    parser.add_argument("--tag")
    parser.add_argument("--print-tag", action="store_true")
    args = parser.parse_args()
    revisions = sorted(set(args.revision))
    if args.print_tag:
        tag = args.tag or _prepare(revisions, None)
    else:
        with TemporaryDirectory() as temp:
            default = _prepare(revisions, Path(temp))
            tag = args.tag or default
            subprocess.run(["docker", "build", "--tag", tag, temp], check=True, stdout=sys.stderr)
    sys.stdout.write(tag + "\n")


if __name__ == "__main__":
    main()
