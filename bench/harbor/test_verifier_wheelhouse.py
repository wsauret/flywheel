import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from verifier_wheelhouse import (
    WheelhousePolicy,
    extract_requirements,
    prepare_wheelhouse,
    validate_wheelhouse,
)


class VerifierWheelhouseTest(unittest.TestCase):
    def test_extracts_unique_pins_across_pip_segments_and_uvx_options(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            pip_script = root / "pip.sh"
            uvx_script = root / "uvx.sh"
            pip_script.write_text(
                "pip install pytest==8.4.1 requests==2.32.4 --break-system-packages && pip install second==2\n",
                encoding="utf-8",
            )
            uvx_script.write_text(
                "uvx \\\n  -p 3.13 \\\n  -w pytest==8.4.1 \\\n  -w numpy==2.3.4 \\\n  --with=third==3 pytest tests.py\n",
                encoding="utf-8",
            )

            self.assertEqual(
                extract_requirements([pip_script, uvx_script]),
                ("numpy==2.3.4", "pytest==8.4.1", "requests==2.32.4", "second==2", "third==3"),
            )

    def test_rejects_unsupported_uvx_python(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            script = Path(directory) / "test.sh"
            script.write_text("uvx -p 3.11 -w pytest==8.4.1 pytest tests.py\n", encoding="utf-8")

            with self.assertRaisesRegex(RuntimeError, "only 3.13 is sealed"):
                extract_requirements([script])

    def test_rejects_package_source_and_interpreter_overrides(self) -> None:
        commands = (
            "uvx --index https://example.invalid/simple -p 3.13 -w pytest==8.4.1 pytest tests.py\n",
            "pip install --python-version=3.11 pytest==8.4.1\n",
            "pip install --editable=git+https://example.invalid/package pytest==8.4.1\n",
        )
        with tempfile.TemporaryDirectory() as directory:
            script = Path(directory) / "test.sh"
            for command in commands:
                with self.subTest(command=command):
                    script.write_text(command, encoding="utf-8")
                    with self.assertRaisesRegex(RuntimeError, "unsupported"):
                        extract_requirements([script])

    def test_rejects_unpinned_verifier_dependency(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            script = Path(directory) / "test.sh"
            script.write_text("pip install pytest\n", encoding="utf-8")

            with self.assertRaisesRegex(RuntimeError, "exact package pin"):
                extract_requirements([script])

    def test_rejects_and_rebuilds_a_published_cache_after_same_size_tampering(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            policy = WheelhousePolicy(("pytest==8.4.1",), ("manylinux_2_28_x86_64",))

            def download(requirement: str, platform: str, destination: Path) -> None:
                (destination / f"{requirement.split('==')[0]}-{platform}.whl").write_bytes(b"wheel")

            wheelhouse = prepare_wheelhouse(root, policy, download)
            manifest = json.loads((wheelhouse / "manifest.json").read_text(encoding="utf-8"))
            wheel = wheelhouse / manifest["files"][0]["name"]
            wheel.chmod(0o644)
            wheel.write_bytes(b"other")
            wheel.chmod(0o444)

            with self.assertRaisesRegex(RuntimeError, "digest"):
                validate_wheelhouse(wheelhouse, policy)
            rebuilt = prepare_wheelhouse(root, policy, download)
            validate_wheelhouse(rebuilt, policy)
            self.assertEqual(wheel.read_bytes(), b"wheel")

    def test_published_wheelhouse_is_read_only_and_reusable(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            policy = WheelhousePolicy(("pytest==8.4.1",), ("manylinux_2_28_x86_64",))
            calls: list[tuple[str, str]] = []

            def download(requirement: str, platform: str, destination: Path) -> None:
                calls.append((requirement, platform))
                (destination / "pytest-8.4.1-py3-none-any.whl").write_bytes(b"wheel")

            first = prepare_wheelhouse(root, policy, download)
            second = prepare_wheelhouse(root, policy, download)

            self.assertEqual(first, second)
            self.assertEqual(calls, [("pytest==8.4.1", "manylinux_2_28_x86_64")])
            self.assertEqual(os.stat(first).st_mode & 0o777, 0o555)
            self.assertEqual(os.stat(first / "manifest.json").st_mode & 0o777, 0o444)
            self.assertEqual(os.stat(first / "pytest-8.4.1-py3-none-any.whl").st_mode & 0o777, 0o444)

    def test_recovers_an_incomplete_cache_and_removes_abandoned_staging(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            policy = WheelhousePolicy(("pytest==8.4.1",), ("manylinux_2_28_x86_64",))
            abandoned = root / f".{policy.digest()}.interrupted"
            abandoned.mkdir()
            (abandoned / "partial.whl").write_bytes(b"partial")
            incomplete = root / policy.digest()
            incomplete.mkdir()
            (incomplete / "partial.whl").write_bytes(b"partial")

            def download(_requirement: str, _platform: str, destination: Path) -> None:
                (destination / "pytest-8.4.1-py3-none-any.whl").write_bytes(b"wheel")

            published = prepare_wheelhouse(root, policy, download)

            validate_wheelhouse(published, policy)
            self.assertFalse(abandoned.exists())
            self.assertFalse((incomplete / "partial.whl").exists())

    def test_runner_seals_the_planned_wheelhouse_before_local_launch(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            config = root / "config.json"
            config.write_text("{}")
            wheels = root / "offline wheels"
            wheels.mkdir()
            plan = root / "plan.json"
            plan.write_text(json.dumps({
                "dry_run": False, "grade": "test", "warning": "", "auth_profile": "offline",
                "source_commit": "test", "agent_package": {"repository": "test", "ref": "test", "commit": "test"},
                "execution_mode": "local", "generated_config": str(config), "prebuild": False,
                "download_command": ["true"], "wheelhouse_command": ["printf", "%s", str(wheels)],
            }))
            # Run only the real config transformation. The launcher gets a plan and a synthetic exit status.
            bun = root / "bun"
            bun.write_text("""#!/bin/sh
case "$3" in
    prepare) echo "$PLAN" ;;
    add-wheelhouse) exec "$REAL_BUN" "$@" ;;
    run-local) [ "$4" = "$PLAN" ] && cp config.json launched.json && exit 23; exit 1 ;;
    *) exit 1 ;;
esac
""")
            bun.chmod(0o700)
            env = dict(os.environ, PATH=f"{root}:{os.environ['PATH']}", PLAN=str(plan), REAL_BUN=shutil.which("bun"))
            result = subprocess.run([Path(__file__).with_name("run-harbor.sh")], cwd=root, env=env)
            self.assertEqual(result.returncode, 23)
            generated = json.loads((root / "launched.json").read_text())
            mount, = generated["environment"]["mounts"]
            self.assertEqual(mount["source"], str(wheels))
            self.assertTrue(mount["read_only"])
            verifier = generated["verifier"]["env"]
            self.assertEqual(verifier["PIP_NO_INDEX"], "1")
            self.assertEqual(verifier["UV_NO_CONFIG"], "1")
            self.assertEqual(verifier["PIP_FIND_LINKS"], f"file://{mount['target']}")
            self.assertEqual(verifier["UV_FIND_LINKS"], mount["target"])

    def test_runner_is_executable(self) -> None:
        runner = Path(__file__).parent / "run-harbor.sh"

        self.assertTrue(runner.stat().st_mode & 0o100)


if __name__ == "__main__":
    unittest.main()
