"""Check the coding build's private context before its Docker boundary."""

import hashlib
import json
import re
import runpy
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

EVALS = Path(__file__).parents[1]
SLUGS = ("dasel-html-document-format", "scc-bounded-memory-spilling", "textual-kitty-key-phases")


@pytest.fixture
def context_inputs(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Path, Path, str, str]:
    """Supply local treatment commits and a cache with pinned test inputs and excluded files."""
    repo = tmp_path / "repo"
    repo.mkdir()
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(tmp_path / "no-config"))
    for role in ("AUTHOR", "COMMITTER"):
        monkeypatch.setenv(f"GIT_{role}_NAME", "Test")
        monkeypatch.setenv(f"GIT_{role}_EMAIL", "test@example.org")

    def git(*args: str) -> str:
        return subprocess.run(["git", *args], cwd=repo, stdout=subprocess.PIPE, check=True, text=True).stdout.strip()

    def write(name: str, content: str) -> None:
        path = repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)

    git("init", "--quiet", "--template=")
    for name in ("package.json", "bun.lock", "bunfig.toml", "scripts/patch-deps.ts"):
        write(name, "{}")
    write("src/subject.ts", "baseline")
    git("add", ".")
    baseline = git("commit-tree", git("write-tree"), "-m", "baseline")
    write("src/subject.ts", "candidate")
    git("add", ".")
    candidate = git("commit-tree", git("write-tree"), "-p", baseline, "-m", "candidate")
    write("src/subject.ts", "controller")
    write("bench/chat-ab/coding-trial.ts", "native")
    write("bench/chat-ab/tasks/example/answer.patch", "excluded")
    git("add", "bench/chat-ab/tasks")
    write("bench/evals/suites/coding.py", "suite")
    write("bench/evals/suites/coding_worker.py", "worker")
    write("bench/evals/suites/worker_support.py", "support")
    write("bench/evals/Dockerfile.coding", "FROM scratch")
    write("bench/evals/guidance_image.py", (EVALS / "guidance_image.py").read_text())
    shutil.copyfile(EVALS / "coding_image.py", repo / "bench/evals/coding_image.py")
    monkeypatch.delitem(sys.modules, "guidance_image", raising=False)
    monkeypatch.syspath_prepend(str(repo / "bench/evals"))

    task_dir = tmp_path / "tasks"
    catalog: dict[str, dict] = {}
    for index, slug in enumerate(SLUGS, 1):
        package = str(index) * 64
        package_dir = task_dir / slug / package
        files = {
            "instruction.md": f"Request for {slug}",
            "task.toml": "original task metadata",
            "environment/Dockerfile": "original builder",
            "tests/test.sh": f"Test for {slug}",
            "tests/test.patch": "hidden tests",
        }
        for name, content in {**files, "solution/solve.sh": "excluded", "tests/extra.sh": "excluded"}.items():
            path = package_dir / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content)
        catalog[slug] = {
            "base": "a" * 40,
            "package": f"sha256:{package}",
            "image": f"public.ecr.aws/d3j8x8q7/swe-bench-202605@sha256:{package}",
            "agent_s": 5400,
            "verifier_s": 1800,
            "files": {name: hashlib.sha256(content.encode()).hexdigest() for name, content in files.items()},
        }
        write(f"bench/evals/coding_checks/{slug}/check.py", f"Check for {slug}")
        catalog[slug]["check"] = {"files": {"check.py": hashlib.sha256(f"Check for {slug}".encode()).hexdigest()}}
    write("bench/evals/coding_cases.json", json.dumps(catalog))
    return repo / "bench/evals/coding_image.py", task_dir, baseline, candidate


def test_coding_build(
    context_inputs: tuple[Path, Path, str, str],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Pass Docker only one case's sealed task files, immutable sources, and its digest-pinned task image."""
    builder, task_dir, baseline, candidate = context_inputs
    slug, package = SLUGS[1], task_dir / SLUGS[1] / ("2" * 64)
    args = [str(builder), "--case", slug, "--task-dir", str(task_dir), "--revision", candidate, "--revision", baseline]
    context = tmp_path / "context"
    original = subprocess.run
    builds = []

    def capture(command: list[str], **kwargs) -> subprocess.CompletedProcess:
        if command[0] == "docker":
            builds.append(command)
            shutil.copytree(command[-1], context)
            return subprocess.CompletedProcess(command, 0)
        return original(command, **kwargs)

    monkeypatch.setattr(subprocess, "run", capture)
    monkeypatch.setattr(sys, "argv", [*args, "--print-tag"])
    runpy.run_path(str(builder), run_name="__main__")
    tag = capsys.readouterr().out.strip()
    assert tag.startswith(f"flywheel-coding:{slug}-")
    assert not builds

    monkeypatch.setattr(sys, "argv", args)
    runpy.run_path(str(builder), run_name="__main__")
    assert capsys.readouterr().out.strip() == tag
    assert len(builds) == 1
    assert builds[0][:4] == ["docker", "build", "--platform", "linux/amd64"]
    assert [value for flag, value in zip(builds[0], builds[0][1:], strict=False) if flag == "--build-arg"] == [
        f"CASE={slug}",
        f"TASK_IMAGE=public.ecr.aws/d3j8x8q7/swe-bench-202605@sha256:{'2' * 64}",
    ]

    controller = context / "controller"
    assert json.loads((controller / "revisions.json").read_bytes()) == sorted([baseline, candidate])
    controller_stamp = (controller / "controller.sha256").read_text().strip()
    assert len(controller_stamp) == 64
    assert (controller / "bench/chat-ab/coding-trial.ts").read_text() == "native"
    assert (controller / "bench/evals/suites/coding_worker.py").read_text() == "worker"
    assert (controller / "bench/evals/suites/worker_support.py").read_text() == "support"
    assert (controller / "src/subject.ts").read_text() == "controller"
    for revision, expected in [(baseline, "baseline"), (candidate, "candidate")]:
        assert (context / "treatments" / revision / "src/subject.ts").read_text() == expected
        assert (context / "packages/treatments" / revision / "bun.lock").is_file()
    names = {"instruction.md", "tests/test.sh", "tests/test.patch"}
    fixtures = context / "cases"
    assert {p.relative_to(fixtures).as_posix() for p in fixtures.rglob("*") if p.is_file()} == {
        f"{slug}/{name}" for name in names
    }
    for name in names:
        assert (fixtures / slug / name).read_bytes() == (package / name).read_bytes()
    assert not (controller / "bench/chat-ab/tasks").exists()
    sources = runpy.run_path(str(builder))
    assert sources["controller_identity"]() == controller_stamp
    (builder.parents[2] / "bench/chat-ab/campaign-policy.ts").write_text("changed execution policy")
    assert sources["controller_identity"]() != controller_stamp
    revisions = sorted([baseline, candidate])
    tags = {sources["_prepare"](case, revisions, task_dir, None)[0] for case in SLUGS}
    assert len(tags) == len(SLUGS) and tag not in tags


def test_coding_build_accepts_a_case_without_a_check(context_inputs: tuple[Path, Path, str, str]) -> None:
    """A case that has no check files yet still gets a worker image."""
    builder, task_dir, baseline, _ = context_inputs
    slug, path = SLUGS[0], builder.parent / "coding_cases.json"
    catalog = json.loads(path.read_bytes())
    del catalog[slug]["check"]
    path.write_text(json.dumps(catalog))
    shutil.rmtree(builder.parent / "coding_checks" / slug)

    tag, _ = runpy.run_path(str(builder))["_prepare"](slug, [baseline], task_dir, None)

    assert tag.startswith(f"flywheel-coding:{slug}-")


@pytest.mark.parametrize("rust", [True, False])
def test_image_stages_the_rust_toolchain_only_for_a_rust_task(tmp_path: Path, rust: bool) -> None:
    """Run the recipe's own staging commands. The base image gives every task a rustup, but only Rust tasks crates."""
    root, toolchain = tmp_path / "root", tmp_path / "cases/example/toolchain"
    toolchain.mkdir(parents=True)
    for name in ("go/pkg", ".cargo/bin", ".rustup/toolchains", *([".cargo/registry"] if rust else [])):
        (root / name).mkdir(parents=True)
    recipe = (EVALS / "Dockerfile.coding").read_text().replace("\\\n", "")
    steps = re.findall(r"if \[ -d /root/.*?; fi", recipe)
    script = "\n".join(steps).replace("/root/", f"{root}/").replace("/opt/cases/", f"{tmp_path}/cases/")

    subprocess.run(["sh", "-ec", script], env={"PATH": "/usr/bin:/bin", "CASE": "example"}, check=True)

    staged = {path.relative_to(toolchain).as_posix() for path in toolchain.glob("*/*")}
    rust_homes = {"cargo/bin", "cargo/registry", "rustup/toolchains"}
    assert staged == {"go/pkg"} | (rust_homes if rust else set())
    assert (root / ".rustup").exists() is not rust


@pytest.mark.parametrize("mutation", ["replace", "link", "check"])
def test_coding_build_refuses_bad_inputs(
    context_inputs: tuple[Path, Path, str, str], tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mutation: str
) -> None:
    """Reject modified input bytes and linked inputs, even when the link target matches the pin."""
    builder, task_dir, baseline, _ = context_inputs
    path = task_dir / SLUGS[0] / ("1" * 64) / "tests/test.sh"
    if mutation == "replace":
        path.write_text("unexpected bytes")
        error = "hash mismatch.*tests/test.sh"
    elif mutation == "check":
        (builder.parent / "coding_checks" / SLUGS[0] / "check.py").write_text("unexpected bytes")
        error = "hash mismatch.*check.py"
    else:
        outside = tmp_path / "outside.sh"
        path.replace(outside)
        path.symlink_to(outside)
        error = "regular file.*tests/test.sh"
    monkeypatch.setattr(
        sys,
        "argv",
        [str(builder), "--case", SLUGS[0], "--task-dir", str(task_dir), "--revision", baseline, "--print-tag"],
    )
    with pytest.raises(ValueError, match=error):
        runpy.run_path(str(builder), run_name="__main__")
