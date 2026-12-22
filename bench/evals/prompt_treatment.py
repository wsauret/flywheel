"""Compile one private exact-text prompt delta into a pinned worker input."""

import hashlib
import json
import os
import re
import subprocess
from collections.abc import Callable
from pathlib import Path, PurePosixPath
from typing import TypedDict

ASSETS = {
    "engineering-doctrine": "src/infra/definitions/agent-assets/engineering-doctrine.md",
    "chat-body": "src/orchestration/agent-runtime/request/prompt/model-chat-body.ts",
}
PROJECT_LOADER = "src/orchestration/agent-runtime/request/prompt/instructions/project-instructions.ts"
PROJECT_SEAM = "  const globalFile = probeFile("
PROJECT_GROUP = """  const evaluationInstructions: string = CONTENT;
  if (evaluationInstructions.trim()) {
    const path = join(projectRoot, "AGENTS.eval.md");
    projectFiles.push({
      path, logicalPath: path, content: evaluationInstructions, label: "Project evaluation instructions (AGENTS.eval.md)",
      scope: "project", allowedRoots: boundaries.projectRoots,
    });
  }
"""
PROJECT_SET = "  const { sections, userGlobal } = collectInstructionSections(input);"
PROJECT_EDIT = """  const projectRoot = resolve(input.projectRoot);
  if (process.env.FLYWHEEL_EVAL_PROJECT_ROOT === projectRoot) {
    const { path, sha256, start, end, replacement } = SETTINGS;
    const logicalPath = join(projectRoot, path);
    const matching = sections.filter((section): section is InstructionFile =>
      "content" in section && section.scope === "project" && section.logicalPath === logicalPath);
    const file = matching[0];
    if (matching.length !== 1 || !file) throw new Error("Selected project instruction is not loaded");
    const original = Buffer.from(file.content);
    if (new Bun.CryptoHasher("sha256").update(original).digest("hex") !== sha256) {
      throw new Error("Selected project instruction changed");
    }
    const edited = Buffer.concat([original.subarray(0, start), Buffer.from(replacement), original.subarray(end)]).toString("utf8");
    const mentions = (text: string) => extractMentionPaths(text, file.path, resolve(input.accountHome), projectRoot);
    if (JSON.stringify(mentions(edited)) !== JSON.stringify(mentions(file.content))) {
      throw new Error("A native project instruction treatment cannot change its import paths");
    }
    file.content = edited;
  }
"""


class PromptPin(TypedDict):
    """Content-free identity carried by plans, images and trial requests."""

    version: int
    sha256: str
    target: str
    direction: str
    allowedLoss: float | None
    beforeSha256: str
    afterSha256: str


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _unique(pairs: list[tuple[str, object]]) -> dict[str, object]:
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate prompt delta fields")
    return result


def _native_project_edit(loader: str, selected: object, before: str, after: str, anchor: object) -> tuple[str, str]:
    if not isinstance(selected, dict) or selected.keys() != {"path", "text"}:
        raise ValueError("projectFile must contain a project-relative path and the exact original text")
    path, original = selected["path"], selected["text"]
    if not isinstance(path, str) or not isinstance(original, str):
        raise ValueError("projectFile path and text must be strings")
    relative = PurePosixPath(path)
    if (
        not relative.parts
        or relative.is_absolute()
        or str(relative) != path
        or any(part == ".." for part in relative.parts)
        or "\\" in path
        or "\x00" in path
    ):
        raise ValueError("projectFile.path must be a normalized project-relative POSIX path")
    needle = before if before else anchor
    if not isinstance(needle, str) or not needle.strip():
        raise ValueError("the native project instruction rule or addition anchor must match once")
    pos = original.find(needle)
    if pos < 0 or pos != original.rfind(needle):
        raise ValueError("the native project instruction rule or addition anchor must match once")
    if before and anchor is not None:
        raise ValueError("project instruction edits and removals use before as their exact anchor")
    try:
        start = len(original[:pos].encode())
        end = start + len(needle.encode())
        if not before:
            start = end
        sha = _sha(original.encode())
    except UnicodeError:
        raise ValueError("the original project instruction text must be valid UTF-8") from None
    if loader.count(PROJECT_SET) != 1:
        raise ValueError("the pinned revision does not support native project instruction replacement")

    def render(start: int, end: int, replacement: str) -> str:
        settings = json.dumps({"path": path, "sha256": sha, "start": start, "end": end, "replacement": replacement})
        return loader.replace(PROJECT_SET, PROJECT_SET + "\n" + PROJECT_EDIT.replace("SETTINGS", settings))

    return render(0, 0, ""), render(start, end, after)


def compile_prompt(
    root: Path, revision: str, expected: str, git: Callable[..., bytes], destination: Path | None = None
) -> PromptPin:
    """Validate the private input against the pinned source and optionally stage root-only arm bytes."""
    if not re.fullmatch(r"[0-9a-f]{64}", expected):
        raise ValueError("prompt_delta must be a lowercase SHA-256, not prompt text or a path")
    try:
        path = Path(os.environ["FLYWHEEL_PROMPT_TREATMENT_FILE"]).resolve(strict=True)
        if path.is_relative_to(root) and (
            git("ls-files", "--", str(path.relative_to(root)))
            or not git("check-ignore", "--", str(path.relative_to(root)))
        ):
            raise ValueError("the prompt delta file must be outside Git or ignored")
        data = path.read_bytes()
    except (KeyError, OSError):
        raise ValueError("set FLYWHEEL_PROMPT_TREATMENT_FILE to the private prompt delta file") from None
    if _sha(data) != expected:
        raise ValueError("the private file does not match prompt_delta")
    try:
        spec = json.loads(data, object_pairs_hook=_unique)
    except (UnicodeError, ValueError):
        raise ValueError("the private prompt delta must be a JSON object without duplicate keys") from None
    if not isinstance(spec, dict) or spec.keys() - {
        "target",
        "before",
        "after",
        "anchor",
        "allowedLoss",
        "projectFile",
    }:
        raise ValueError("unexpected private prompt delta fields")
    target, before, after = (spec.get(key) for key in ("target", "before", "after"))
    if target == "core-system":
        raise ValueError("core-system is inactive in root Chat; use chat-body or engineering-doctrine")
    if target not in (*ASSETS, "project-instructions") or not isinstance(before, str) or not isinstance(after, str):
        raise ValueError("expected a supported target and exact before and after strings")
    if before.strip() == after.strip() or any(s and not s.strip() for s in (before, after)):
        raise ValueError("the delta must add, edit or remove one nonempty rule or group")
    try:
        before_bytes, after_bytes = before.encode(), after.encode()
    except UnicodeError:
        raise ValueError("prompt rules must be valid UTF-8") from None
    direction = "add" if not before else "remove" if not after else "edit"
    loss = spec.get("allowedLoss")
    if loss is not None and (type(loss) not in (int, float) or not 0 <= loss <= 1 or direction != "remove"):
        raise ValueError("allowedLoss must be an absolute fraction from 0 to 1 on a removal")

    def source(name: str) -> str:
        return git("show", f"{revision}:{name}").decode()

    baseline = None
    anchor = spec.get("anchor")
    native_project = "projectFile" in spec
    if native_project and target != "project-instructions":
        raise ValueError("projectFile is only supported for project-instructions")
    if target == "project-instructions":
        path_in_source = PROJECT_LOADER
        loader = source(path_in_source)
        if native_project:
            baseline, candidate = _native_project_edit(loader, spec["projectFile"], before, after, anchor)
        else:
            if "anchor" in spec:
                raise ValueError("a virtual project instruction treatment supplies the whole experimental rule group")
            if loader.count(PROJECT_SEAM) != 1:
                raise ValueError("the pinned revision does not support native project prompt treatments")
            baseline = loader.replace(
                PROJECT_SEAM, PROJECT_GROUP.replace("CONTENT", json.dumps(before)) + PROJECT_SEAM, 1
            )
            candidate = loader.replace(
                PROJECT_SEAM, PROJECT_GROUP.replace("CONTENT", json.dumps(after)) + PROJECT_SEAM, 1
            )
    else:
        path_in_source = ASSETS[target]
        original = source(path_in_source)
        if direction == "add":
            if not isinstance(anchor, str) or not anchor.strip():
                raise ValueError("bundled prompt additions need one exact literal anchor")
            needle, replacement = anchor, anchor + after
        else:
            if "anchor" in spec:
                raise ValueError("bundled prompt edits and removals use before as their exact anchor")
            needle, replacement = before, after
        if target == "chat-body":
            compiled = subprocess.run(
                ["bun", "run", str(root / "bench/chat-ab/prompt-chat-body.ts")],
                cwd=root,
                input=json.dumps({"source": original, "needle": needle, "replacement": replacement}).encode(),
                capture_output=True,
                check=False,
            )
            if compiled.returncode:
                raise ValueError("the exact rule or anchor must match one literal segment of the pinned chat body")
            candidate = compiled.stdout.decode()
        else:
            if original.count(needle) != 1:
                raise ValueError("the exact bundled prompt anchor must match once")
            candidate = original.replace(needle, replacement, 1)
            markers = r"(?m)^[ \t]*(\{\{(?:if:[^\n]*|else|end)\}\})[ \t]*$"
            if re.findall(markers, original) != re.findall(markers, candidate):
                raise ValueError("a prompt delta must not modify capability markers")
    pin = PromptPin(
        version=1,
        sha256=expected,
        target=target,
        direction=direction,
        allowedLoss=loss,
        beforeSha256=_sha(before_bytes),
        afterSha256=_sha(after_bytes),
    )
    if destination is not None:
        destination.mkdir(mode=0o700)
        files = {"candidate": _sha(candidate.encode())}
        (destination / "candidate").write_bytes(candidate.encode())
        if baseline is not None:
            files["baseline"] = _sha(baseline.encode())
            (destination / "baseline").write_bytes(baseline.encode())
        (destination / "manifest.json").write_text(
            json.dumps(
                {
                    "pin": pin,
                    "revision": revision,
                    "path": path_in_source,
                    "before": before,
                    "after": after,
                    "files": files,
                    **({"nativeProject": True} if native_project else {}),
                }
            )
        )
    return pin
