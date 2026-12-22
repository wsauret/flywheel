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
from runpy import run_path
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
WORKER_CODE = (
    ":(glob)bench/chat-ab/*.ts",
    ":(glob)bench/evals/src/**/*.py",
    "bench/evals/guidance_image.py",
    "bench/evals/prompt_treatment.py",
)
WORKER_DATA = (
    "bench/shared/claude-setup-token.ts",
    "bench/shared/runtime.ts",
    "bench/shared/sum.ts",
    "bench/tasks/qualify.ts",
    "bench/evals/pyproject.toml",
    "bench/evals/uv.lock",
)
HARNESS_CODE = (*WORKER_CODE, ":(glob)bench/evals/suites/**/*.py", "bench/evals/Dockerfile.guidance")
HARNESS_DATA = (*WORKER_DATA, "bench/chat-ab/guidance", "bench/chat-ab/tasks")


class PromptImageError(ValueError):
    """The requested private delta cannot be installed in a worker image."""


def _git(*args: str, cwd: Path = ROOT, data: bytes | None = None) -> bytes:
    # A private build context can be below the checkout. git apply would skip paths outside that subdirectory.
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_CEILING_DIRECTORIES=str(cwd.parent), GIT_NO_LAZY_FETCH="1", GIT_CONFIG_GLOBAL=os.devnull)
    return subprocess.run(
        ["git", "--no-replace-objects", *args], cwd=cwd, env=env, check=True, stdout=subprocess.PIPE, input=data
    ).stdout


def pinned_revision(value: str) -> str:
    """Accept only a full lowercase Git SHA, not a branch or tag name."""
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
        commit = pinned_revision(sandbox["commit"])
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


def controller_digest(harness_code: tuple[str, ...], harness_data: tuple[str, ...], staging: Path | None = None) -> str:
    """Hash exactly the allowed controller files, optionally staging those same bytes."""
    digest = hashlib.sha256()
    selected = (*SOURCE, *harness_code, *harness_data)
    tracked = _git("ls-files", "-z", "--", *selected).decode().split("\0")
    deleted = _git("ls-files", "-z", "--deleted", "--", *selected).decode().split("\0")
    additions = _git("ls-files", "-z", "--others", "--exclude-standard", "--", *harness_code).decode().split("\0")
    for name in sorted((set(tracked) - set(deleted)).union(additions)):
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
        if staging:
            target = staging / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)
            target.chmod(mode)
    return digest.hexdigest()


def worker_image_digest(revisions: list[str], controller: str, prompt_delta: str | None = None) -> str:
    """Bind the controller contents and packaged revisions to one image tag."""
    prompt_bytes = bytes.fromhex(prompt_delta) if prompt_delta else b""
    return hashlib.sha256(json.dumps(revisions).encode() + bytes.fromhex(controller) + prompt_bytes).hexdigest()


def prompt_identity(revision: str, sha256: str, destination: Path | None = None) -> dict:
    """Validate the requested prompt delta against the exact source the worker will install."""
    compile_prompt = run_path(str(ROOT / "bench/evals/prompt_treatment.py"))["compile_prompt"]
    try:
        return compile_prompt(ROOT, revision, sha256, _git, destination)
    except subprocess.CalledProcessError:
        raise PromptImageError("cannot read the pinned prompt source or the private input is not ignored") from None
    except ValueError as error:
        raise PromptImageError(str(error)) from None


def prepare_worker_sources(
    revisions: list[str],
    context: Path | None,
    harness_code: tuple[str, ...],
    harness_data: tuple[str, ...],
    prompt_delta: str | None = None,
) -> str:
    """Stage the controller, pinned treatments, their identities, and package install inputs."""
    for revision in revisions:
        if _git("cat-file", "-t", revision).strip() != b"commit":
            raise ValueError(f"{revision} is not a commit")
    controller = context / "controller" if context else None
    digest = controller_digest(harness_code, harness_data, controller)
    if prompt_delta is not None:
        if len(revisions) != 1:
            raise PromptImageError("a prompt image requires one common pinned revision")
        prompt_identity(revisions[0], prompt_delta, controller / "prompt-treatment" if controller else None)
    if context and controller:
        manifest = json.dumps(revisions).encode()
        (controller / "revisions.json").write_bytes(manifest)
        (controller / "controller.sha256").write_text(digest + "\n")
        for revision in revisions:
            _archive(revision, SOURCE, context / "treatments" / revision)
        # Keep the expensive Linux install layer independent of changes to the controller and the source.
        for root in (controller, *(context / "treatments" / r for r in revisions)):
            for name in (*MANIFESTS, "scripts/patch-deps.ts"):
                if not (root / name).exists():
                    continue
                target = context / "packages" / root.relative_to(context) / name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(root / name, target)
    return worker_image_digest(revisions, digest, prompt_delta)


def _prepare(revisions: list[str], context: Path | None, prompt_delta: str | None = None) -> str:
    digest = prepare_worker_sources(revisions, context, HARNESS_CODE, HARNESS_DATA, prompt_delta)
    if context:
        shutil.copyfile(context / "controller/bench/evals/Dockerfile.guidance", context / "Dockerfile")
        _fixtures(context)
    return f"flywheel-guidance:{digest}"


def main() -> None:
    """Print the tag of a local build, or compute it without Docker when passed --print-tag."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--revision", action="append", type=pinned_revision, required=True)
    parser.add_argument("--tag")
    parser.add_argument("--prompt-delta", help="SHA-256 of FLYWHEEL_PROMPT_TREATMENT_FILE")
    parser.add_argument("--print-tag", action="store_true")
    args = parser.parse_args()
    revisions = sorted(set(args.revision))
    try:
        if args.print_tag:
            default = _prepare(revisions, None, args.prompt_delta) if args.prompt_delta or not args.tag else args.tag
            tag = args.tag or default
        else:
            with TemporaryDirectory() as temp:
                default = _prepare(revisions, Path(temp), args.prompt_delta)
                tag = args.tag or default
                subprocess.run(["docker", "build", "--tag", tag, temp], check=True, stdout=sys.stderr)
    except PromptImageError as error:
        parser.error(str(error))
    sys.stdout.write(tag + "\n")


if __name__ == "__main__":
    main()
