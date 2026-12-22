"""Plans, run directories, and the identity checks that guard reuse of saved trials."""

import hashlib
import importlib.util
import json
import sys
from collections.abc import Callable, Mapping, Sequence
from contextvars import ContextVar
from functools import cache
from pathlib import Path
from typing import Any, Literal, NotRequired, TypedDict, TypeVar
from uuid import uuid4

from paired_evals import ARMS, JSON, Arm, Case, EvalsError, Suite, Treatment

PLAN_FILE = "plan.json"
FORMAT = 1
_RESOLUTION: ContextVar[dict[tuple[object, ...], Any] | None] = ContextVar("paired_evals.resolution", default=None)
_T = TypeVar("_T")


def share_resolution(resolve: Callable[..., _T], *args: object) -> _T:
    """Reuse identical input work only within the current pair of treatment resolutions."""
    memo = _RESOLUTION.get()
    if memo is None:
        return resolve(*args)
    key = (resolve, *args)
    if key not in memo:
        memo[key] = resolve(*args)
    return memo[key]


class SuiteEntry(TypedDict):
    """The suite of a plan."""

    path: str
    name: str
    version: str
    interpretation: NotRequired[str]
    pair_order: NotRequired[Literal["balanced"]]
    separate_measured_cost: NotRequired[Literal[True]]


class TreatmentEntry(TypedDict):
    """One resolved treatment of a plan."""

    ref: str
    settings: dict[str, str]
    identity: JSON


class CaseEntry(TypedDict):
    """The identity of one planned case."""

    id: str
    version: str
    input_sha256: str


class Plan(TypedDict):
    """The saved plan of a run; everything in it except ``format`` is the run identity."""

    format: int
    suite: SuiteEntry
    treatments: dict[Arm, TreatmentEntry]
    cases: list[CaseEntry]
    repeats: int
    cloud: NotRequired[dict[str, JSON]]
    cloud_run_id: NotRequired[str]


def digest(value: object) -> str:
    """Returns the SHA-256 of the canonical JSON form of a value."""
    text = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
    return hashlib.sha256(text.encode()).hexdigest()


def plan_id(plan: Plan) -> str:
    """Identify the experiment design independently of the S3 namespace for this execution."""
    return digest({key: value for key, value in plan.items() if key != "cloud_run_id"})[:12]


@cache
def load_suite(path: Path) -> Suite:
    """Import a trusted suite once per command so preparation and execution share the same object.

    Raises:
        EvalsError: The file is missing or does not define a `Suite` named ``suite``.
    """
    if not path.is_file():
        raise EvalsError(f"suite module {path} not found")
    name = f"paired_evals_suite_{digest(str(path))[:16]}"
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise EvalsError(f"cannot import suite module {path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    # A same-length edit within the same second can appear fresh to a timestamp-based bytecode cache.
    exec(compile(path.read_bytes(), str(path), "exec"), module.__dict__)
    suite = getattr(module, "suite", None)
    if not isinstance(suite, Suite):
        raise EvalsError(f"{path} must define `suite = Suite(...)`")
    return suite


def case_identity(case: Case) -> CaseEntry:
    """Returns the identity of a case: its id, its version, and the hash of its input."""
    return {"id": case.id, "version": case.version, "input_sha256": digest(case.input)}


def build_plan(
    suite_path: Path,
    treatments: Mapping[Arm, tuple[str, Mapping[str, str]]],
    case_ids: Sequence[str] | None,
    repeats: int,
) -> Plan:
    """Builds the deterministic plan of a run.

    Args:
        suite_path: Path of the suite module.
        treatments: The reference and settings of each arm.
        case_ids: The cases to run, in suite order, or None for every case.
        repeats: Trials per case and arm.

    Returns:
        The plan: the suite, both resolved treatments, the identity of every selected case, and the repeats.

    Raises:
        EvalsError: The selection names an unknown case or selects nothing, or ``repeats`` is below 1.
    """
    path = suite_path.resolve()
    suite = load_suite(path)
    if repeats < 1:
        raise EvalsError("repeats must be at least 1")
    cases = list(suite.cases)
    if case_ids is not None:
        unknown = sorted(set(case_ids) - {case.id for case in cases})
        if unknown:
            raise EvalsError(f"unknown cases: {', '.join(unknown)}")
        cases = [case for case in cases if case.id in case_ids]
    if not cases:
        raise EvalsError("the plan selects no cases")
    resolved: dict[Arm, TreatmentEntry] = {}
    token = _RESOLUTION.set({})
    try:
        for arm in ARMS:
            ref, settings = treatments[arm]
            try:
                identity = suite.resolve(ref, settings)
            except Exception as error:
                raise EvalsError(f"{arm} treatment {ref!r} refused: {error}") from error
            resolved[arm] = {
                "ref": ref,
                "settings": dict(sorted(settings.items())),
                "identity": identity,
            }
    finally:
        _RESOLUTION.reset(token)
    entry: SuiteEntry = {"path": str(path), "name": suite.name, "version": suite.version}
    if suite.interpretation is not None:
        entry["interpretation"] = suite.interpretation
    if suite.balance_pair_order:
        entry["pair_order"] = "balanced"
    if suite.separate_measured_cost:
        entry["separate_measured_cost"] = True
    return {
        "format": FORMAT,
        "suite": entry,
        "treatments": resolved,
        "cases": [case_identity(case) for case in cases],
        "repeats": repeats,
    }


def treatment(plan: Plan, arm: Arm) -> Treatment:
    """Returns the treatment of one arm of a plan."""
    entry = plan["treatments"][arm]
    return Treatment(ref=entry["ref"], settings=entry["settings"], identity=entry["identity"])


def trial_identity(plan: Plan, case: CaseEntry, arm: Arm) -> str:
    """Returns the identity of every trial of one planned case on one arm."""
    return digest(
        {
            "suite": plan["suite"],
            "case": case,
            "arm": arm,
            "treatment": plan["treatments"][arm],
            "cloud": plan.get("cloud"),
            "run": plan.get("cloud_run_id"),
        }
    )


def trial_key(case_id: str, arm: str, repeat: int) -> str:
    """Returns the key that names one trial in grades and reports."""
    return f"{case_id}:{arm}:{repeat}"


def planned_trials(plan: Plan) -> dict[str, str]:
    """Returns the identity of every planned trial by its key."""
    return {
        trial_key(case["id"], arm, repeat): trial_identity(plan, case, arm)
        for case in plan["cases"]
        for arm in ARMS
        for repeat in range(1, plan["repeats"] + 1)
    }


def create_run(run_dir: Path, plan: Plan) -> None:
    """Creates a private run directory that holds the plan.

    Raises:
        EvalsError: The directory already exists.
    """
    if run_dir.exists():
        raise EvalsError(f"{run_dir} already exists; continue it with `evals resume {run_dir}`")
    run_dir.mkdir(mode=0o700, parents=True)
    (run_dir / ".gitignore").write_text("*\n")
    if "cloud" in plan:
        # Identical plans are independent experiments. Only a resume reuses a remote result.
        plan["cloud_run_id"] = uuid4().hex
    (run_dir / PLAN_FILE).write_text(json.dumps(plan, indent=2, sort_keys=True) + "\n")


def read_plan(run_dir: Path) -> Plan:
    """Reads the plan of a run directory.

    Raises:
        EvalsError: The directory holds no plan of this format.
    """
    path = run_dir / PLAN_FILE
    if not path.is_file():
        raise EvalsError(f"{run_dir} is not a run directory: {PLAN_FILE} is missing")
    plan: Plan = json.loads(path.read_text())
    if plan.get("format") != FORMAT:
        raise EvalsError(f"{path} has format {plan.get('format')!r}; this version reads format {FORMAT}")
    if ("cloud" in plan) != ("cloud_run_id" in plan):
        raise EvalsError("incomplete cloud identity in saved plan")
    return plan


def verify_run(run_dir: Path, *, cases_only: bool = False) -> tuple[Plan, Suite]:
    """Plans the run again from the current suite and refuses any drift from the saved plan.

    Args:
        run_dir: The run directory.
        cases_only: Compare only the case identities, as a regrade needs, instead of the whole plan.

    Returns:
        The saved plan and the loaded suite.

    Raises:
        EvalsError: The suite, a treatment, a case, or the repeats differ from the saved plan.
    """
    plan = read_plan(run_dir)
    suite_path = Path(plan["suite"]["path"])
    suite = load_suite(suite_path)
    current = {case.id: case_identity(case) for case in suite.cases}
    historical = [case_identity(case) for case in suite.historical_cases if case.id in current] if cases_only else []
    drifted = [case["id"] for case in plan["cases"] if current.get(case["id"]) != case and case not in historical]
    if drifted:
        raise EvalsError(f"case content changed since the run was planned: {', '.join(drifted)}; start a new run")
    if suite.name != plan["suite"]["name"]:
        raise EvalsError("the suite name changed; start a new run")
    if cases_only:
        return plan, suite
    treatments = {arm: (entry["ref"], entry["settings"]) for arm, entry in plan["treatments"].items()}
    fresh = build_plan(suite_path, treatments, [case["id"] for case in plan["cases"]], plan["repeats"])
    saved = dict(plan)
    changed = [section for section, value in dict(fresh).items() if digest(value) != digest(saved[section])]
    if changed:
        raise EvalsError(f"the run identity changed ({', '.join(changed)}); start a new run")
    return plan, suite
