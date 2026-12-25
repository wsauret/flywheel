"""Convert a downloaded SWE-rebench task package into the package shape that the coding worker image reads."""

import argparse
import hashlib
import io
import json
import re
import sys
import tomllib
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
CATALOG = HERE.parent / "coding_cases.json"
# The verifier file that every DeepSWE 1.1 package holds.
GRADER_SHA256 = "47cc9eaadf21e636323c360ec4fa786f0733ec9fd1d21ea5a5717ff9f8c4077c"


def _scorer_archive(tests: Path) -> bytes:
    """Pack the nested scorer package, because the worker installs the tests of a case as flat files."""
    paths = sorted((tests / "swan").rglob("*.py"))
    # Python 3.11 finds a package without __init__.py in an archive only when the archive names its directory.
    folders = sorted({folder for path in paths for folder in path.relative_to(tests).parents} - {Path()})
    entries = [(f"{folder.as_posix()}/", b"") for folder in folders]
    entries += [(path.relative_to(tests).as_posix(), path.read_bytes()) for path in paths]
    data = io.BytesIO()
    # Stored, not compressed: the compressed bytes depend on the zlib build.
    with zipfile.ZipFile(data, "w", zipfile.ZIP_STORED) as archive:
        for name, content in entries:
            info = zipfile.ZipInfo(name)
            # The default names the converting platform, which would give Windows another package hash.
            info.create_system = 3
            archive.writestr(info, content)
    return data.getvalue()


def _command(path: Path) -> bytes:
    # The subject shares /tmp with the verifier. A report that it left there must not be read.
    command = path.read_text().replace("/tmp/rebench-", "$TMPDIR/rebench-")
    if "/tmp/" in command:
        raise ValueError(f"{path.name} uses /tmp for something other than its report")
    return command.encode()


def _image(name: str) -> str:
    image = re.fullmatch(r"(docker\.io/swerebenchv2/[^:@/]+)(?::[^:@/]+)?(@sha256:[0-9a-f]{64})", name)
    if not image:
        raise ValueError(f"expected a digest-pinned SWE-rebench image, not {name}")
    return image[1] + image[2]


def convert(source: Path, grader: bytes, base: str) -> tuple[dict[str, bytes], dict]:
    """Return the files of the converted package and its catalog entry without judged tests.

    Raises:
        ValueError: The grader or the source package does not have the expected shape.
    """
    if hashlib.sha256(grader).hexdigest() != GRADER_SHA256:
        raise ValueError("expected the grader.py of a DeepSWE 1.1 package")
    if not re.fullmatch(r"[0-9a-f]{40}", base):
        raise ValueError("expected a full lowercase base commit")
    tests = source / "tests"
    config = json.loads((tests / "config.json").read_bytes())
    task = (source / "task.toml").read_bytes()
    limits = tomllib.loads(task.decode())
    grading = {
        "base_commit": base,
        "f2p_node_ids": config["FAIL_TO_PASS"],
        "p2p_node_ids": config["PASS_TO_PASS"],
        "grade": {
            "format": "ctrf",
            "node_id": "name",
            "tool_label": "swe-rebench",
            "reports": ["/logs/verifier/source-ctrf.json"],
        },
    }
    files = {
        "instruction.md": (source / "instruction.md").read_bytes(),
        "task.toml": task,
        "tests/config.json": json.dumps(config | grading, indent=1).encode(),
        "tests/grader.py": grader,
        "tests/swan.zip": _scorer_archive(tests),
        "tests/test.patch": (tests / "test_patch.diff").read_bytes(),
        **{f"tests/{name}": _command(tests / name) for name in ("build_command.sh", "test_command.sh")},
        **{
            f"tests/{name}": (tests / name).read_bytes()
            for name in ("strenum.py", "swan_log_parsers.py", "typing_extensions.py")
        },
        **{f"tests/{name}": (HERE / name).read_bytes() for name in ("report.py", "test.sh")},
    }
    hashes = {name: hashlib.sha256(files[name]).hexdigest() for name in sorted(files)}
    entry = {
        "base": base,
        "package": f"sha256:{hashlib.sha256(json.dumps(hashes).encode()).hexdigest()}",
        "image": _image(config["image_name"]),
        "agent_s": int(limits["agent"]["timeout_sec"]),
        "verifier_s": int(limits["verifier"]["timeout_sec"]),
        "files": hashes,
    }
    return files, entry


def main() -> None:
    """Write the converted package to the task directory and print its catalog entry."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="downloaded package; its folder name is the case id")
    parser.add_argument("--task-dir", type=Path, required=True, help="root for <case>/<package SHA>/")
    parser.add_argument("--grader", type=Path, required=True, help="tests/grader.py of any DeepSWE 1.1 package")
    parser.add_argument("--base", help="commit of the repository in the task image; default: the catalog's")
    args = parser.parse_args()
    source = args.source.resolve()
    known = json.loads(CATALOG.read_bytes()).get(source.name, {})
    base = args.base or known.get("base")
    if not base:
        parser.error(f"{source.name} is not in the catalog, so --base is required")
    files, entry = convert(source, args.grader.read_bytes(), base)
    package = args.task_dir / source.name / entry["package"].removeprefix("sha256:")
    for name, content in files.items():
        path = package / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
    # The catalog owns these judgements. A conversion only repeats them.
    judged = {key: known.get(key, []) for key in ("flaky_tests", "disputed_tests")}
    sys.stdout.write(json.dumps({source.name: entry | judged}, indent=2) + "\n")


if __name__ == "__main__":
    main()
