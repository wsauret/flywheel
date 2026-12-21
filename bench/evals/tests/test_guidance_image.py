"""Exercise the worker build context without sending files to Docker or using a developer's Git history."""

import json
import runpy
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

BUILDER = Path(__file__).parents[1] / "guidance_image.py"


def test_guidance_build(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]) -> None:
    """Bind the tag to controller bytes and pinned treatments, never to results or a mutable checkout revision."""
    repo = tmp_path / "repo"
    repo.mkdir()
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(tmp_path / "no-config"))
    for role in ("AUTHOR", "COMMITTER"):
        monkeypatch.setenv(f"GIT_{role}_NAME", "Test")
        monkeypatch.setenv(f"GIT_{role}_EMAIL", "test@example.org")

    def git(*args: str, cwd: Path = repo) -> str:
        return subprocess.run(["git", *args], cwd=cwd, stdout=subprocess.PIPE, check=True, text=True).stdout.strip()

    def write(name: str, content: str) -> Path:
        path = repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)
        return path

    git("init", "--quiet", "--template=")
    write(".gitignore", "bench/*/results/\n")
    git("add", ".")
    ancestor = git("commit-tree", git("write-tree"), "-m", "not a fixture")
    write("src/subject.ts", "pinned")
    write("src/tools/results/truncation.ts", "runtime")
    write("src/.hidden", "not source")
    write("bench/chat-ab/guidance/cases.json", '{"cases": [{"id": "sample", "kind": "challenge"}]}')
    write("package.json", "{}\n")
    git("add", ".")
    base = git("commit-tree", git("write-tree"), "-p", ancestor, "-m", "base")
    for name in ("bunfig.toml", "bun.lock", "scripts/patch-deps.ts", "scripts/source-cli.ts"):
        write(name, "{}")
    sandbox = {
        "commit": base,
        "paths": ["src", "package.json"],
        "patch": "sandbox.patch",
        "setup": [["bun", "install"]],
    }
    write("bench/chat-ab/tasks/sample/task.json", json.dumps({"sandbox": sandbox}))
    write(
        "bench/chat-ab/tasks/sample/sandbox.patch",
        '--- a/package.json\n+++ b/package.json\n@@ -1 +1 @@\n-{}\n+{"patched":true}\n',
    )
    git("add", ".")
    head = git("commit-tree", git("write-tree"), "-p", base, "-m", "second")
    builder = write("bench/evals/guidance_image.py", BUILDER.read_text())
    write("bench/evals/Dockerfile.guidance", "FROM scratch")
    write("bench/evals/suites/guidance.py", "suite")
    write("src/subject.ts", "controller")
    write("bench/chat-ab/guidance-trial.ts", "first")

    def run(*args: str) -> str:
        monkeypatch.setattr(sys, "argv", [str(builder), "--revision", head, *args])
        runpy.run_path(str(builder), run_name="__main__")
        return capsys.readouterr().out.strip()

    first = run("--print-tag")
    write("bench/chat-ab/guidance-trial.ts", "second")
    tag = run("--print-tag")
    assert first != tag
    assert run("--revision", base, "--print-tag") != tag
    write("private/key", "secret")
    write("bench/chat-ab/results/secret.ts", "secret")
    write("bench/evals/results/secret.py", "secret")
    write("bench/evals/auth.json", "secret")
    write("bench/evals/suites/auth.json", "secret")
    write("bench/chat-ab/tasks/sample/auth.json", "secret")
    write("src/untracked.ts", "secret")
    assert run("--print-tag", "--revision", head) == tag
    context = tmp_path / "context"
    original = subprocess.run

    def capture(command: list[str], **kwargs) -> subprocess.CompletedProcess:
        if command[0] == "docker":
            shutil.copytree(command[-1], context)
            return subprocess.CompletedProcess(command, 0)
        return original(command, **kwargs)

    monkeypatch.setattr(subprocess, "run", capture)
    assert run("--revision", head) == tag
    controller = context / "controller"
    treatment = context / "treatments" / head
    assert json.loads((controller / "revisions.json").read_text()) == [head]
    assert (controller / "src/subject.ts").read_text() == "controller"
    assert (controller / "src/tools/results/truncation.ts").read_text() == "runtime"
    assert (controller / "bench/chat-ab/guidance-trial.ts").read_text() == "second"
    assert json.loads((context / "fixtures/sample/package.json").read_text()) == {"patched": True}
    assert (treatment / "src/subject.ts").read_text() == "pinned"
    assert not (treatment / "bench").exists()
    assert not (treatment / "src/.hidden").exists()
    assert not (treatment / ".git").exists()
    assert not any(p.read_bytes() == b"secret" for p in context.rglob("*") if p.is_file())
    assert git("show", f"{base}:src/subject.ts", cwd=controller) == "pinned"
    assert git("cat-file", "--batch-all-objects", "--batch-check=%(objecttype)", cwd=controller).count("commit") == 1
    with pytest.raises(SystemExit, match="2"):
        run("--print-tag", "--revision", "HEAD")
