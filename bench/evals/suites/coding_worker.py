"""Stage and run the two isolated phases of a coding trial inside the worker image."""

import ctypes
import json
import os
import re
import shutil
import signal
import stat
import subprocess
import sys
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory
from time import monotonic

import anyio

from paired_evals import EvalsError

_SUBJECT = 10001
_VERIFIER = 10002
_CONTROLLER = Path("/opt/controller")
_APP = Path("/app")
_CASES = Path("/opt/cases")
_TESTS = Path("/tests")
_CHECK = Path("/check")
CHECKS = Path(__file__).resolve().parents[1] / "coding_checks"
_LOGS = Path("/logs")
# The language homes of the task image. bench/chat-ab/coding-trial.ts names the subject's copy.
_SUBJECT_TOOLCHAIN = Path("/opt/subject-toolchain")
_VERIFIER_TOOLCHAIN = Path("/opt/verifier-toolchain")
_REPORTS = _LOGS / "verifier"
_WORKER = run_path(str(Path(__file__).with_name("worker_support.py")))


def _environment() -> dict[str, str]:
    return {"PATH": os.environ["PATH"]}


def _toolchain_environment(toolchain: Path) -> dict[str, str]:
    env = {**_environment(), "GOPATH": str(toolchain / "go"), "PNPM_HOME": str(toolchain / "pnpm")}
    cargo = toolchain / "cargo"
    if cargo.is_dir():
        # Last on PATH: the phase user owns this directory, so it must not shadow a system command.
        env["PATH"] += f":{cargo / 'bin'}"
        env |= {"CARGO_HOME": str(cargo), "RUSTUP_HOME": str(toolchain / "rustup")}
    return env


def _copy(source: Path, target: Path) -> None:
    subprocess.run(
        ["cp", "-a", "--reflink=auto", str(source), str(target)],
        cwd="/",
        env=_environment(),
        capture_output=True,
        check=True,
    )


def _own_tree(target: Path, uid: int, gid: int) -> None:
    subprocess.run(
        ["chown", "-hR", f"{uid}:{gid}", str(target)], cwd="/", env=_environment(), capture_output=True, check=True
    )


def _stage(case: Path, base: str, uid: int, toolchain: Path) -> None:
    _copy(case / "app", _APP)
    revision = (
        subprocess.run(
            ["git", "-c", "safe.directory=/app", "--no-replace-objects", "rev-parse", "HEAD"],
            cwd=_APP,
            env=_environment(),
            capture_output=True,
            check=True,
        )
        .stdout.decode()
        .strip()
    )
    if revision != base:
        raise EvalsError("coding fixture checkout does not match its pinned base")
    _own_tree(_APP, uid, uid)
    _copy(case / "toolchain", toolchain)
    _own_tree(toolchain, uid, uid)


def _require_settled(uid: int) -> None:
    # The native launcher owns its process tree. Never inspect or stage a second phase while an unowned process remains.
    for status in Path("/proc").glob("[0-9]*/status"):
        try:
            lines = status.read_text().splitlines()
        except (FileNotFoundError, ProcessLookupError):
            continue
        state = next(line.split()[1] for line in lines if line.startswith("State:"))
        ids = next(line.split()[1:] for line in lines if line.startswith("Uid:"))
        if state not in ("Z", "X") and str(uid) in ids:
            raise EvalsError("coding phase left an unowned process in its worker")


async def subject(request_path: Path, request: dict, output: Path, snapshot: bytes) -> int:
    """Run the native coding driver with the access-only snapshot on stdin."""
    with _WORKER["progress"]("coding", "staging"):
        _require_settled(_SUBJECT)
        _stage(_CASES / request["case"], request["base"], _SUBJECT, _SUBJECT_TOOLCHAIN)
    command = [*_WORKER["BUN"], "bench/chat-ab/coding-trial.ts", "run", str(request_path), str(output)]
    try:
        code = await _WORKER["native"](
            command, cwd=_CONTROLLER, env={**_environment(), "CODING_WORKER": "1"}, snapshot=snapshot
        )
        _require_settled(_SUBJECT)
        return code
    finally:
        shutil.rmtree(_APP)
        shutil.rmtree(_SUBJECT_TOOLCHAIN)


def _verifier_network() -> None:
    # The original verifier has no external network. Same-task Fargate cannot use a new network namespace.
    # Deny network socket creation while leaving Unix sockets available to the test runtimes.
    lib = ctypes.CDLL("libseccomp.so.2")
    lib.seccomp_init.argtypes = [ctypes.c_uint32]
    lib.seccomp_init.restype = ctypes.c_void_p
    lib.seccomp_release.argtypes = [ctypes.c_void_p]
    lib.seccomp_rule_add_array.argtypes = [
        ctypes.c_void_p,
        ctypes.c_uint32,
        ctypes.c_int,
        ctypes.c_uint,
        ctypes.c_void_p,
    ]
    lib.seccomp_load.argtypes = [ctypes.c_void_p]
    lib.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]

    class _ArgCmp(ctypes.Structure):
        _fields_ = [
            ("arg", ctypes.c_uint),
            ("op", ctypes.c_int),
            ("datum_a", ctypes.c_uint64),
            ("datum_b", ctypes.c_uint64),
        ]

    allow = 0x7FFF0000
    deny_eperm = 0x00050001
    not_equal = 1
    unix_socket = 1
    context = lib.seccomp_init(allow)
    if not context:
        raise OSError("cannot allocate the verifier network filter")
    try:
        family = _ArgCmp(0, not_equal, unix_socket, 0)
        socket_call = lib.seccomp_syscall_resolve_name(b"socket")
        if socket_call < 0 or lib.seccomp_rule_add_array(context, deny_eperm, socket_call, 1, ctypes.byref(family)):
            raise OSError("cannot configure the verifier network filter")
        # Submission code must not use io_uring to create a socket outside the socket syscall.
        io_uring = lib.seccomp_syscall_resolve_name(b"io_uring_setup")
        if io_uring < 0 or lib.seccomp_rule_add_array(context, deny_eperm, io_uring, 0, None):
            raise OSError("cannot configure the verifier I/O filter")
        if lib.seccomp_load(context):
            raise OSError("cannot install the verifier network filter")
    finally:
        lib.seccomp_release(context)


def _require_isolated_network() -> None:
    # Docker's network-none namespace may expose disabled tunnels. Check active interfaces, not their names.
    up = 0x1
    loopback = 0x8
    interfaces = list(Path("/sys/class/net").glob("*/flags"))
    if not interfaces or any(int(path.read_text(), 16) & (up | loopback) == up for path in interfaces):
        raise OSError("the local verifier requires Docker's isolated network")


def _enter_verifier(network_filter: bool, command: list[str]) -> None:
    # Run from trusted code with no candidate-controlled environment before dropping into /app.
    if ctypes.CDLL(None).prctl(38, 1, 0, 0, 0) != 0:  # PR_SET_NO_NEW_PRIVS
        raise OSError("cannot disable new verifier privileges")
    if network_filter:
        _verifier_network()
    else:
        _require_isolated_network()
    os.setgroups([])
    os.setgid(_VERIFIER)
    os.setuid(_VERIFIER)
    os.umask(0o077)
    os.chdir(_APP)
    os.execvp(command[0], command)


def _read_report(name: str) -> bytes | None:
    """Read a report that submitted code could have replaced. Refuse a link, another file type or a huge file."""
    path = _REPORTS / name
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 64 * 1024 * 1024:
        return None
    return path.read_bytes()


def _failed_tests(verdict: dict, pinned: dict) -> dict[str, list[str]] | None:
    """Name the failed tests of a verdict, or None when the report does not explain its counts."""
    failed: dict[str, list[str]] = {"f2p": [], "p2p": []}
    try:
        for test in json.loads(_read_report("ctrf.json") or b"")["results"]["tests"]:
            if test["status"] != "passed":
                bucket, _, name = test["name"].partition("] ")
                failed[bucket.removeprefix("[")].append(name)
    except (AttributeError, KeyError, TypeError, ValueError):
        return None
    for bucket, names in failed.items():
        known = {test.strip() for test in pinned[f"{bucket}_node_ids"]}
        if not known.issuperset(names) or len(names) != verdict[f"{bucket}_total"] - verdict[f"{bucket}_passed"]:
            return None
    return failed


def _copy_reports(output: Path) -> tuple[int, list[str]] | None:
    """Export the verdict and the ids of its failed tests. Return both, or None when there is no valid verdict."""
    # The pinned grader's raw reports and log hold hidden test code. Only counts and pinned test ids leave the worker.
    try:
        verdict = json.loads(_read_report("reward.json") or b"")
    except ValueError:
        return None
    if not isinstance(verdict, dict) or type(verdict.get("reward")) is not int or verdict["reward"] not in (0, 1):
        return None
    pinned = json.loads((_TESTS / "config.json").read_bytes())
    safe = {"reward": verdict["reward"]}
    for prefix in ("f2p", "p2p"):
        passed_key, total_key = f"{prefix}_passed", f"{prefix}_total"
        passed, total = verdict.get(passed_key), verdict.get(total_key)
        if (
            type(passed) is not int
            or type(total) is not int
            or not 0 <= passed <= total <= len(pinned[f"{prefix}_node_ids"])
        ):
            return None
        safe.update({passed_key: passed, total_key: total})
    if "apply_failed" in verdict:
        # No test ran, so there is no failed test to name.
        if type(verdict["apply_failed"]) is not int or verdict["apply_failed"] != 1:
            return None
        safe["apply_failed"] = 1
        failed: dict[str, list[str]] | None = {"f2p": [], "p2p": []}
    else:
        failed = _failed_tests(safe, pinned)
    if failed is None:
        return None
    (output / "reward.json").write_text(json.dumps(safe))
    (output / "failed-tests.json").write_text(json.dumps(failed))
    return safe["reward"], [*failed["f2p"], *failed["p2p"]]


def _install(directory: Path, sources: list[Path]) -> None:
    """Give the verifier user its own read-only copies."""
    directory.mkdir(mode=0o750)
    os.chown(directory, 0, _VERIFIER)
    for source in sources:
        target = directory / source.name
        shutil.copyfile(source, target)
        os.chown(target, 0, _VERIFIER)
        target.chmod(0o440)


def _clear_reports() -> None:
    if _REPORTS.exists():
        shutil.rmtree(_REPORTS)
    _REPORTS.mkdir(mode=0o700)
    os.chown(_REPORTS, _VERIFIER, _VERIFIER)


async def _launch(command: list[str], home: str, timeout: int, *, network_filter: bool) -> int | None:
    """Run one command in /app as the verifier user. Return its exit code, or None when it exceeded the timeout."""
    env = {
        **_toolchain_environment(_VERIFIER_TOOLCHAIN),
        "HOME": home,
        "TMPDIR": home,
        "LANG": "C.UTF-8",
        # The original verifiers default to this directory. A check needs the packages that they compiled.
        "GOCACHE": str(_APP / ".gocache"),
        "GOPROXY": "off",
        "GOSUMDB": "off",
        "GOTOOLCHAIN": "local",
        "CI": "1",
    }
    exit_code = None
    async with await anyio.open_process(
        [sys.executable, "-I", str(Path(__file__)), "filter" if network_filter else "isolated", *command],
        cwd="/",
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    ) as process:
        try:
            with anyio.move_on_after(timeout):
                exit_code = await process.wait()
        finally:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
    _require_settled(_VERIFIER)
    return exit_code


async def _original(
    request: dict, output: Path, case: dict, evidence: Path, home: str, *, network_filter: bool
) -> tuple[int, list[str]] | None:
    """Replay the committed patch on a fresh checkout with the unchanged tests, and export the verdict."""
    for path in (_APP, _VERIFIER_TOOLCHAIN, _TESTS, _LOGS):
        if path.exists():
            shutil.rmtree(path)
    source = _CASES / request["case"]
    _stage(source, request["base"], _VERIFIER, _VERIFIER_TOOLCHAIN)
    _install(_TESTS, [source / name for name in case["files"] if name.startswith("tests/")])
    _install(_LOGS, [])
    _install(_LOGS / "artifacts", [output / "model.patch"])
    _clear_reports()
    code = await _launch(["/bin/bash", "/tests/test.sh"], home, case["verifier_s"], network_filter=network_filter)
    (evidence / "process.json").write_text(json.dumps({"exit": code}))
    return _copy_reports(evidence) if code == 0 else None


def _check_verdict(report: dict, code: int | None) -> tuple[bool | None, dict[str, bool]]:
    """Read the verdict and the scored assertions of a check. The verdict is None unless a complete report states it."""
    raw = _read_report(report["file"]) or b""
    # A check that builds its own helper, such as Dasel's CLI build, reports a full disk as a failed assertion.
    if b"no space left on device" in raw:
        return None, {}
    data = {}
    if report.get("format") == "go-test":
        lines = re.findall(r"^\s*--- (PASS|FAIL): (\S+)", raw.decode(errors="replace"), re.MULTILINE)
        found = {name: kind == "PASS" for kind, name in lines}
    else:
        try:
            data = json.loads(raw)
        except ValueError:
            return None, {}
        if not isinstance(data, dict):
            return None, {}
        found = data.get(report["assertions"]) if "assertions" in report else data
    if isinstance(found, dict):
        # The checks also report cases that the instruction leaves open. They never score.
        assertions = {
            name: value in (True, "ok", "pass") for name, value in found.items() if not name.startswith("disputed")
        }
    elif isinstance(found, list) and all(isinstance(name, str) for name in found):
        # This check names only the assertions that failed.
        assertions = dict.fromkeys(found, False)
    else:
        return None, {}
    if "verdict" in report:
        verdict = data.get(report["verdict"])
    else:
        verdict = all(assertions.values()) if assertions else None
    # The exit code never decides alone, because bash and the language runtimes also exit 1 when the disk is full.
    if verdict in (True, "pass") and code == 0:
        return True, assertions
    if verdict in (False, "fail") and code in (0, 1):
        return False, assertions
    return None, assertions


async def _supplementary(slug: str, case: dict, evidence: Path, home: str, *, network_filter: bool) -> None:
    """Run the check on the tree and build caches that the original verifier left, and export its verdict."""
    check = case["check"]
    _clear_reports()
    # Submitted code ran in the original verifier. The check becomes readable only after that run has settled.
    _install(_CHECK, [CHECKS / slug / name for name in check["files"]])
    started = monotonic()
    code = await _launch(check["command"], home, check["timeout_s"], network_filter=network_filter)
    seconds = round(monotonic() - started, 1)
    passed, assertions = _check_verdict(check["report"], code)
    (evidence / "supplementary.json").write_text(
        json.dumps(
            {"files": check["files"], "exit": code, "seconds": seconds, "pass": passed, "assertions": assertions}
        )
    )


async def verify(request: dict, output: Path, case: dict, *, network_filter: bool) -> None:
    """Grade the committed patch with the original verifier and then the case's check, if any, as a separate user.

    The original verifier runs a second time when every failed test is known to be flaky. The second verdict
    decides, and `first-run` keeps the first one.
    """
    _require_settled(_SUBJECT)
    _require_settled(_VERIFIER)
    evidence = output / "verifier"
    evidence.mkdir(mode=0o700)
    with TemporaryDirectory(prefix="coding-verifier-") as home:
        os.chown(home, _VERIFIER, _VERIFIER)
        verdict = await _original(request, output, case, evidence, home, network_filter=network_filter)
        if verdict and verdict[1] and set(verdict[1]) <= set(case["flaky_tests"]):
            first = output / "first-run"
            evidence.rename(first)
            evidence.mkdir(mode=0o700)
            first.rename(evidence / first.name)
            with _WORKER["progress"]("coding", "verifier_rerun"):
                verdict = await _original(request, output, case, evidence, home, network_filter=network_filter)
        if verdict and "check" in case:
            with _WORKER["progress"]("coding", "supplementary_check"):
                await _supplementary(request["case"], case, evidence, home, network_filter=network_filter)
    owner = output.stat()
    if owner.st_uid != os.getuid() or owner.st_gid != os.getgid():
        _own_tree(evidence, owner.st_uid, owner.st_gid)


if __name__ == "__main__":
    _enter_verifier(sys.argv[1] == "filter", sys.argv[2:])
