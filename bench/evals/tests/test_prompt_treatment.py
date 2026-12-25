"""Prove prompt pins through both live planners and the common image builder, without admission."""

import hashlib
import json
import runpy
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

import pytest

from paired_evals.cli import main

EVALS = Path(__file__).resolve().parents[1]
ROOT = EVALS.parents[1]


@pytest.mark.parametrize(
    ("lane", "case"),
    [("guidance", "approval-required"), ("coding", "dasel-html-document-format")],
)
def test_prompt_plan(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture, lane: str, case: str
) -> None:
    """Both production planners pin a private removal and reject a second setting or changed bytes."""
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    file = tmp_path / "private.json"
    data = b'{"target":"project-instructions","before":"synthetic private rule","after":"","allowedLoss":0.05}'
    file.write_bytes(data)
    sha = hashlib.sha256(data).hexdigest()
    monkeypatch.setenv("FLYWHEEL_PROMPT_TREATMENT_FILE", str(file))
    command = [
        "run",
        str(EVALS / "suites" / f"{lane}.py"),
        "--baseline",
        revision,
        "--candidate",
        revision,
        "--cases",
        case,
        "--set",
        "model=synthetic",
        "--set",
        "provider=opencode_go",
        "--set",
        "auth_profile=synthetic",
        "--set",
        f"prompt_delta={sha}",
        "--run-dir",
        str(tmp_path / "unused"),
    ]
    assert main(command) == 0
    captured = capsys.readouterr()
    assert captured.out.count('"direction": "remove"') == 2
    assert captured.out.count('"allowedLoss": 0.05') == 2
    assert "synthetic private rule" not in captured.out + captured.err
    assert not (tmp_path / "unused").exists()
    assert main([*command, "--candidate-set", "effort=low"]) != 0
    assert "same effort" in capsys.readouterr().err
    file.write_bytes(data + b"\n")
    assert main(command) != 0
    assert "does not match prompt_delta" in capsys.readouterr().err


@pytest.mark.integration
@pytest.mark.parametrize(
    ("target", "source"),
    [
        ("engineering-doctrine", "src/infra/definitions/agent-assets/engineering-doctrine.md"),
        ("chat-body", "src/orchestration/agent-runtime/request/prompt/model-chat-body.ts"),
    ],
)
def test_prompt_image(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, target: str, source: str) -> None:
    """The private image binds a precise prompt change and refuses a TypeScript syntax edit."""
    image = runpy.run_path(str(EVALS / "guidance_image.py"))
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    baseline = subprocess.check_output(["git", "show", f"{revision}:{source}"], cwd=ROOT)
    if target == "chat-body":
        source_line = next(line for line in baseline.splitlines() if line.startswith(b"const KEEP_GOING = "))
        anchor = json.loads(source_line.split(b" = ", 1)[1][:-1])
        added = " Treat ${notCode()} as literal text."
    else:
        anchor = next(line for line in baseline.splitlines(keepends=True) if baseline.count(line) == 1).decode()
        added = "A synthetic extra test instruction.\n"
    assert baseline.count(anchor.encode()) == 1
    file = tmp_path / "private.json"
    data = json.dumps({"target": target, "before": "", "after": added, "anchor": anchor}).encode()
    file.write_bytes(data)
    sha = hashlib.sha256(data).hexdigest()
    monkeypatch.setenv("FLYWHEEL_PROMPT_TREATMENT_FILE", str(file))
    revisions = [revision]
    prepare = image["_prepare"]
    plain = prepare(revisions, None)
    tagged = prepare(revisions, None, sha)
    assert plain != tagged
    with TemporaryDirectory(dir=tmp_path) as staging:
        context = Path(staging)
        assert prepare(revisions, context, sha) == tagged
        private = context / "controller/prompt-treatment"
        assert (context / "treatments" / revision / source).read_bytes() == baseline
        assert (private / "candidate").read_bytes() == baseline.replace(anchor.encode(), (anchor + added).encode(), 1)
        assert not (private / "baseline").exists()
        assert not (context / "treatments" / revision / "prompt-treatment").exists()
    if target == "chat-body":
        unsafe = json.dumps(
            {"target": target, "before": "const KEEP_GOING =", "after": "globalThis.changed ="}
        ).encode()
        file.write_bytes(unsafe)
        with pytest.raises(ValueError, match="one literal segment"):
            prepare(revisions, None, hashlib.sha256(unsafe).hexdigest())


def test_inactive_core_source_cannot_stage_an_image(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Refuse an inactive asset before an image can stage it."""
    image = runpy.run_path(str(EVALS / "guidance_image.py"))
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    asset = subprocess.check_output(
        ["git", "show", f"{revision}:src/infra/definitions/agent-assets/system-prompt.md"], cwd=ROOT
    )
    data = json.dumps(
        {"target": "core-system", "before": asset.splitlines()[0].decode(), "after": "Inactive replacement"}
    ).encode()
    file = tmp_path / "delta.json"
    file.write_bytes(data)
    monkeypatch.setenv("FLYWHEEL_PROMPT_TREATMENT_FILE", str(file))
    with pytest.raises(ValueError, match="inactive in root Chat"):
        image["_prepare"]([revision], None, hashlib.sha256(data).hexdigest())


def test_native_project_treatment_replaces_the_loaded_section(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Render a pinned native section without changing the fixture or its imports."""
    image = runpy.run_path(str(EVALS / "guidance_image.py"))
    revision = image["_git"]("rev-parse", "HEAD").decode().strip()
    before, after = "Use the synthetic old rule.", "Use the synthetic new rule."
    original = f"Project instructions: café\n@rules.md\n\n{before}\n"
    project, source, home, controller = (tmp_path / name for name in ("project", "source", "home", "controller"))
    for directory in (project, home, controller):
        directory.mkdir()
    (project / "AGENTS.md").write_text(original)
    (project / "rules.md").write_text("Keep this existing imported instruction.")
    (controller / "controller.sha256").write_text("0" * 64)
    delta = tmp_path / "delta.json"
    monkeypatch.setenv("FLYWHEEL_PROMPT_TREATMENT_FILE", str(delta))
    image["_archive"](revision, ("package.json", "scripts/automation-pin.json", "src"), source)
    selector = ROOT / "bench/chat-ab/worker-prompt.ts"
    script = f"""
        const {{ openWorkerPromptSource }} = await import({json.dumps(str(selector))});
        const [source, controller, projectRoot, accountHome, arm] = Bun.argv.slice(1);
        const manifest = await Bun.file(`${{controller}}/prompt-treatment/manifest.json`).json();
        await openWorkerPromptSource(controller, source, {{
          revision: manifest.revision, arm, controller: "0".repeat(64), model: "synthetic", provider: "synthetic",
          effort: "high", prompt: {{ ...manifest.pin, mode: "paired" }},
        }});
        const {{ Log }} = await import(`${{source}}/src/infra/diagnostics/log.ts`);
        Log.suppress();
        const {{ loadAgentInstructionSet }} = await import(`${{source}}/${{manifest.path}}`);
        process.env.FLYWHEEL_EVAL_PROJECT_ROOT = projectRoot;
        const output = loadAgentInstructionSet({{
          executionCwd: projectRoot, projectRoot, accountHome, userDataRoot: `${{accountHome}}/.flywheel`,
        }});
        console.log(JSON.stringify({{ ...output, selectedPath: manifest.path }}));
    """

    def render(arm: str, replacement: str) -> subprocess.CompletedProcess[str]:
        private = controller / "prompt-treatment"
        data = json.dumps(
            {
                "target": "project-instructions",
                "before": before,
                "after": replacement,
                "projectFile": {"path": "AGENTS.md", "text": original},
            }
        ).encode()
        delta.write_bytes(data)
        image["prompt_identity"](revision, hashlib.sha256(data).hexdigest(), private)
        try:
            return subprocess.run(
                [
                    "bun",
                    "--env-file=.env.test",
                    "--conditions=browser",
                    "-e",
                    script,
                    str(source),
                    str(controller),
                    str(project),
                    str(home),
                    arm,
                ],
                cwd=ROOT,
                text=True,
                capture_output=True,
                check=False,
            )
        finally:
            for entry in private.iterdir():
                entry.unlink()
            private.rmdir()

    for arm, replacement, expected in [
        ("baseline", after, before),
        ("candidate", after, after),
        ("candidate", "", ""),
    ]:
        rendered = render(arm, replacement)
        assert rendered.returncode == 0, rendered.stderr
        output = json.loads(rendered.stdout)
        assert output["labels"] == ["Repository instructions (AGENTS.md)", "Imported instructions (rules.md)"]
        assert output["text"].count(before) == int(expected == before)
        assert output["text"].count(after) == int(expected == after)
        assert "Keep this existing imported instruction." in output["text"]
        assert (project / "AGENTS.md").read_text() == original
        selected = (source / output["selectedPath"]).read_text()
        assert (after if arm == "baseline" else before) not in selected
    refused_import = render("candidate", "@other.md")
    assert refused_import.returncode != 0
    assert "cannot change its import paths" in refused_import.stderr
    (project / "AGENTS.md").write_text(original + "\nChanged by the fixture.")
    refused = render("candidate", after)
    assert refused.returncode != 0
    assert "Selected project instruction changed" in refused.stderr
