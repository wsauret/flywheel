"""Stage and run the two isolated phases of a coding trial inside the worker image."""

import ctypes
import json
import os
import shutil
import signal
import stat
import subprocess
import sys
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory, TemporaryFile

import anyio

from paired_evals import EvalsError

_SUBJECT = 10001
_VERIFIER = 10002
_CONTROLLER = Path("/opt/controller")
_APP = Path("/app")
_CASES = Path("/opt/cases")
_TESTS = Path("/tests")
_LOGS = Path("/logs")
_SUBJECT_GO = Path("/opt/subject-go")
_VERIFIER_GO = Path("/opt/verifier-go")
_REPORTS = _LOGS / "verifier"
_WORKER = run_path(str(Path(__file__).with_name("worker_support.py")))


def _environment() -> dict[str, str]:
    return {"PATH": os.environ["PATH"]}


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


def _stage(case: Path, base: str, uid: int, go: Path) -> None:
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
    if (case / "go").is_dir():
        _copy(case / "go", go)
        _own_tree(go, uid, uid)
    else:
        go.mkdir(mode=0o700)
        os.chown(go, uid, uid)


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
        _stage(_CASES / request["case"], request["base"], _SUBJECT, _SUBJECT_GO)
    command = [*_WORKER["BUN"], "bench/chat-ab/coding-trial.ts", "run", str(request_path), str(output)]
    try:
        code = await _WORKER["native"](
            command, cwd=_CONTROLLER, env={**_environment(), "CODING_WORKER": "1"}, snapshot=snapshot
        )
        _require_settled(_SUBJECT)
        return code
    finally:
        shutil.rmtree(_APP)
        shutil.rmtree(_SUBJECT_GO)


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


def _enter_verifier(network_filter: bool) -> None:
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
    os.execv("/bin/bash", ["bash", "/tests/test.sh"])


def _copy_reports(output: Path) -> None:
    # The pinned grader's raw reports and log can name hidden tests, even on success.
    path = _REPORTS / "reward.json"
    try:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 4096:
            return
        verdict = json.loads(path.read_bytes())
    except (FileNotFoundError, ValueError):
        return
    if not isinstance(verdict, dict) or type(verdict.get("reward")) is not int or verdict["reward"] not in (0, 1):
        return
    counts = json.loads((_TESTS / "config.json").read_bytes())
    safe = {"reward": verdict["reward"]}
    for prefix in ("f2p", "p2p"):
        passed_key, total_key = f"{prefix}_passed", f"{prefix}_total"
        passed, total = verdict.get(passed_key), verdict.get(total_key)
        if (
            type(passed) is not int
            or type(total) is not int
            or not 0 <= passed <= total <= len(counts[f"{prefix}_node_ids"])
        ):
            return
        safe.update({passed_key: passed, total_key: total})
    if "apply_failed" in verdict:
        if type(verdict["apply_failed"]) is not int or verdict["apply_failed"] != 1:
            return
        safe["apply_failed"] = 1
    (output / path.name).write_text(json.dumps(safe))


async def verify(request: dict, output: Path, timeout: int, tests: list[str], *, network_filter: bool) -> None:
    """Replay the committed patch with unchanged tests and a separate uid and clean environment."""
    _require_settled(_SUBJECT)
    _require_settled(_VERIFIER)
    case = _CASES / request["case"]
    _stage(case, request["base"], _VERIFIER, _VERIFIER_GO)
    _TESTS.mkdir(mode=0o750)
    os.chown(_TESTS, 0, _VERIFIER)
    for name in tests:
        source = case / name
        dest = _TESTS / source.name
        shutil.copyfile(source, dest)
        os.chown(dest, 0, _VERIFIER)
        dest.chmod(0o440)
    _LOGS.mkdir(mode=0o750)
    os.chown(_LOGS, 0, _VERIFIER)
    artifacts = _LOGS / "artifacts"
    artifacts.mkdir(mode=0o750)
    os.chown(artifacts, 0, _VERIFIER)
    model_patch = artifacts / "model.patch"
    shutil.copyfile(output / "model.patch", model_patch)
    os.chown(model_patch, 0, _VERIFIER)
    model_patch.chmod(0o440)
    _REPORTS.mkdir(mode=0o700)
    os.chown(_REPORTS, _VERIFIER, _VERIFIER)

    evidence = output / "verifier"
    evidence.mkdir(mode=0o700)
    exit_code = None
    with TemporaryDirectory(prefix="coding-verifier-") as home, TemporaryFile() as log:
        os.chown(home, _VERIFIER, _VERIFIER)
        env = {
            **_environment(),
            "HOME": home,
            "TMPDIR": home,
            "LANG": "C.UTF-8",
            "GOPATH": str(_VERIFIER_GO),
            "GOPROXY": "off",
            "GOSUMDB": "off",
            "GOTOOLCHAIN": "local",
            "CI": "1",
        }
        command = [sys.executable, "-I", str(Path(__file__)), "filter" if network_filter else "isolated"]
        async with await anyio.open_process(
            command,
            cwd="/",
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=subprocess.STDOUT,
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
    if exit_code == 0:
        _copy_reports(evidence)
    (evidence / "process.json").write_text(json.dumps({"exit": exit_code}))
    owner = output.stat()
    if owner.st_uid != os.getuid() or owner.st_gid != os.getgid():
        _own_tree(evidence, owner.st_uid, owner.st_gid)


if __name__ == "__main__":
    _enter_verifier(sys.argv[1] == "filter")
