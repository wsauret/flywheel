"""The ``evals`` command: plan, run, resume, grade, and compare paired evaluations.

Exit status: 0 when the command finished and any comparison it printed has a verdict, 1 when it refused, and 2
when the comparison has no verdict because coverage is incomplete.
"""

import argparse
import json
import os
import sys
import time
from collections.abc import Generator, Sequence
from contextlib import contextmanager
from pathlib import Path
from typing import TYPE_CHECKING

from filelock import FileLock, Timeout

from paired_evals import ARMS, Arm, ComparisonGate, EvalsError, Suite
from paired_evals.fargate import CloudConfig
from paired_evals.planning import (
    Plan,
    build_plan,
    create_run,
    load_suite,
    plan_id,
    planned_trials,
    treatment,
    verify_run,
)
from paired_evals.remote import run_worker

# Planning and worker startup do not need the Inspect scheduler or its log readers.
if TYPE_CHECKING:
    from paired_evals.compare import Measure, MeasureName, Report, Total


def _write(text: str) -> None:
    sys.stdout.write(text + "\n")
    sys.stdout.flush()


def _settings(pairs: Sequence[str]) -> dict[str, str]:
    settings = {}
    for pair in pairs:
        key, separator, value = pair.partition("=")
        if not separator or not key:
            raise EvalsError(f"setting {pair!r} must have the form KEY=VALUE")
        settings[key] = value
    return settings


def _admit(plan: Plan, suite: Suite, requested: int | None) -> int:
    cap = suite.max_concurrency
    default = os.cpu_count() or 1
    if "cloud" in plan:
        if suite.local_only:
            raise EvalsError(f"{suite.name} requires local execution")
        config = CloudConfig.from_json(json.dumps(plan["cloud"]))
        mapped = config.case_task_definitions or {}
        if suite.case_workers and (missing := [case["id"] for case in plan["cases"] if case["id"] not in mapped]):
            raise EvalsError(f"case_task_definitions names no task definition for: {', '.join(missing)}")
        cap = min(config.max_tasks, cap or config.max_tasks)
        default = len(planned_trials(plan))
    if requested is not None and requested < 1:
        raise EvalsError("--concurrency must be at least 1")
    if requested is not None and cap is not None and requested > cap:
        raise EvalsError(f"suite {suite.name!r} allows at most {cap} concurrent trials")
    if suite.validate_plan:
        try:
            suite.validate_plan({arm: treatment(plan, arm) for arm in ARMS}, "cloud" in plan)
        except Exception as error:
            raise EvalsError(f"{suite.name} refused the plan: {error}") from error
    return requested or min(default, cap or sys.maxsize)


def _describe_plan(plan: Plan, suite: Suite, concurrency: int) -> None:
    where = "local only" if suite.local_only else "local"
    if "cloud" in plan:
        config = CloudConfig.from_json(json.dumps(plan["cloud"]))
        mapped = config.case_task_definitions or {}
        definitions = dict.fromkeys(mapped.get(case["id"], config.task_definition) for case in plan["cases"])
        where = f"Fargate {config.region} {config.cluster} {' '.join(definitions)}"
    _write(f"Suite {plan['suite']['name']} {plan['suite']['version']} ({plan['suite']['path']})")
    for arm in ARMS:
        entry = plan["treatments"][arm]
        _write(
            f"  {arm:<9} {entry['ref']} settings={json.dumps(entry['settings'])} identity={json.dumps(entry['identity'])}"
        )
    cases = ", ".join(f"{case['id']}@{case['version']}" for case in plan["cases"])
    _write(f"  cases     {cases}")
    trials = len(planned_trials(plan))
    repeats = plan["repeats"]
    count = f"{repeats} {'repeat' if repeats == 1 else 'repeats'}"
    _write(f"  {trials} trials ({count}), concurrency {concurrency}, {where}, plan {plan_id(plan)}")


def _number(value: float | None, *, signed: bool = False) -> str:
    if value is None:
        return "unknown"
    text = f"{value:+,.6f}" if signed else f"{value:,.6f}"
    return text.rstrip("0").rstrip(".")


def _total(measure: "Total") -> str:
    if "subtotal" in measure:
        return f"{_number(measure['subtotal'])} known ({measure['known']}/{measure['of']})"
    return _number(measure["total"])


def _render_cost(label: str, measures: "dict[MeasureName, Measure]") -> None:
    _write(f"  {label:<16} {'baseline':>26} {'candidate':>26} {'paired change':>16}  pairs")
    for name, measure in measures.items():
        _write(
            f"  {name:<16} {_total(measure['baseline']):>26} {_total(measure['candidate']):>26} "
            f"{_number(measure['paired_change'], signed=True):>16}  {measure['pairs']}/{measure['baseline']['of']}"
        )


def _render(report: "Report") -> None:
    _write(f"{report['suite']['name']} | plan {report['plan']} | repeats: {report['repeats']}")
    if interpretation := report["suite"].get("interpretation"):
        _write(interpretation)
    for arm in ARMS:
        entry = report["treatments"][arm]
        _write(f"  {arm}: {entry['ref']} {json.dumps(entry['settings'], sort_keys=True)}")
    coverage = report["coverage"]
    lists = {
        "missing": coverage["missing"],
        "duplicated": coverage["duplicated"],
        "drifted": coverage["drifted"],
        "unplanned": coverage["unplanned"],
    }
    _write(f"Coverage: {coverage['measured']} of {coverage['planned']} planned trials measured")
    errors = {"not measured": coverage["failed"], "ungraded": coverage["ungraded"] if report["grader"] else {}}
    for label, found in errors.items():
        grouped: dict[str, list[str]] = {}
        for trial, error in sorted(found.items()):
            grouped.setdefault((error or "unknown error").splitlines()[0][:160], []).append(trial)
        for detail, keys in grouped.items():
            _write(f"  {label} ({len(keys)}): {', '.join(keys[:5])}{' ...' if len(keys) > 5 else ''}: {detail}")
    for label, keys in lists.items():
        if keys:
            _write(f"  {label}: {', '.join(keys)}")
    earlier = [attempt for attempt in report["attempts"][:-1] if attempt["failed"] or attempt["status"] != "success"]
    for attempt in earlier:
        _write(f"  earlier attempt {attempt['log']}: {len(attempt['failed'])} not measured")
    if report["grader"]:
        _write(f"Grader {report['grader']['version']}, primary metric {report['grader']['primary']}")
        width = max(12, *(len(m["name"]) for m in report["metrics"]))
        _write(f"  {'metric':<{width}}  {'goal':<12} {'baseline':>14} {'candidate':>14} {'change':>14}  paired cases")
        for metric in report["metrics"]:
            _write(
                f"  {metric['name']:<{width}}  {metric['goal']:<12} {_number(metric['baseline']):>14} "
                f"{_number(metric['candidate']):>14} {_number(metric['change'], signed=True):>14}  "
                f"{metric['paired_cases']}/{metric['cases']}"
            )
    primary = report["primary"]
    if primary:
        _write(f"Primary metric: {primary['name']}")
        for label, cases in [
            ("improved", primary["wins"]),
            ("regressed", primary["losses"]),
            ("unchanged", primary["ties"]),
            ("unknown", primary["unpaired"]),
        ]:
            if cases:
                _write(f"  {label} ({len(cases)}): {', '.join(cases)}")
    if "measured_cost" in report:
        _render_cost("All attempts", report["cost"])
        if report["measured_cost"] != report["cost"]:
            _render_cost("Measured trials", report["measured_cost"])
    else:
        _render_cost("trial totals", report["cost"])
    if serving := report.get("serving"):
        for arm in ARMS:
            counts = ", ".join(f"{name} {count}" for name, count in serving["arms"][arm].items())
            _write(f"  requests served, {arm}: {counts or 'unknown'}")
        if note := serving.get("note"):
            _write(note)
    if any(a["failed"] for a in report["attempts"]):
        _write("Totals cover measured trials only. Failed attempts may have incurred additional cost.")
    reasons = f": {'; '.join(report['reasons'])}" if report["reasons"] else ""
    _write(f"Verdict: {report['verdict']}{reasons}")


def _compare(run_dir: Path, grader: str | None, as_json: bool, legacy_gate: ComparisonGate | None) -> int:
    from paired_evals.compare import compare_run

    report = compare_run(run_dir, grader, legacy_gate=legacy_gate)
    if as_json:
        _write(json.dumps(report, indent=2, sort_keys=True))
    else:
        _render(report)
    return 0 if report["verdict"] != "no verdict" else 2


@contextmanager
def _owner(run_dir: Path) -> Generator[None, None, None]:
    if not run_dir.is_dir():
        raise EvalsError(f"{run_dir} is not a run directory")
    try:
        with FileLock(run_dir / ".owner.lock", timeout=0):
            yield
    except Timeout as error:
        raise EvalsError(f"another process owns {run_dir}") from error


def _grade(run_dir: Path, *, render: bool = False, started: float | None = None) -> int:
    from paired_evals.compare import compare_results
    from paired_evals.grading import grade_results

    graded = grade_results(run_dir)
    _write(f"{'Wrote' if graded.wrote else 'Kept existing'} grade {graded.path}")
    if started is not None:
        _write(f"Elapsed through grading: {time.monotonic() - started:.2f}s")
    reporter = graded.suite.report

    def compare() -> "Report":
        return compare_results(
            run_dir,
            graded.plan,
            graded.planned,
            graded.log,
            graded.slots,
            graded.grade,
            include_failure_reasons=reporter is not None,
        )

    comparison = compare() if render else None
    if comparison is not None:
        _render(comparison)
    status = 2 if comparison is not None and comparison["verdict"] == "no verdict" else 0
    if reporter is not None:
        from paired_evals.reporting import publish_report

        try:
            index = publish_report(run_dir, reporter, graded, comparison if comparison is not None else compare())
        except Exception:
            sys.stderr.write(f"Agent report not written; grade available at {graded.path}\n")
        else:
            _write(f"Agent report: {index}")
    return status


def _finish(run_dir: Path, concurrency: int, pending: int, *, rebuild_log: bool = False) -> int:
    from paired_evals.execute import execute

    started = time.monotonic()
    if pending:
        _write(f"Running {pending} {'trial' if pending == 1 else 'trials'} in {run_dir}")
    if pending or rebuild_log:
        execute(run_dir, concurrency)
    return _grade(run_dir, render=True, started=started if pending else None)


def _run(args: argparse.Namespace) -> int:
    shared = _settings(args.set)
    treatments: dict[Arm, tuple[str, dict[str, str]]] = {
        "baseline": (args.baseline, {**shared, **_settings(args.baseline_set)}),
        "candidate": (args.candidate, {**shared, **_settings(args.candidate_set)}),
    }
    cases = args.cases.split(",") if args.cases else None
    plan = build_plan(args.suite, treatments, cases, args.repeats)
    suite = load_suite(Path(plan["suite"]["path"]))
    if args.cloud:
        try:
            cloud = CloudConfig.from_json(args.cloud.read_text())
        except (TypeError, ValueError, KeyError, OSError) as error:
            raise EvalsError(f"invalid --cloud configuration: {error}") from error
        plan["cloud"] = json.loads(cloud.to_json())
    concurrency = _admit(plan, suite, args.concurrency)
    _describe_plan(plan, suite, concurrency)
    trials = len(planned_trials(plan))
    if args.run_dir.exists():
        raise EvalsError(f"{args.run_dir} already exists; continue it with `evals resume {args.run_dir}`")
    if not args.execute:
        _write(f"Dry run: nothing ran. Add --execute to run {trials} trials into {args.run_dir}.")
        return 0
    run_dir = args.run_dir.resolve()
    create_run(run_dir, plan)
    with _owner(run_dir):
        return _finish(run_dir, concurrency, trials)


def _resume(args: argparse.Namespace) -> int:
    from paired_evals.execute import classify_trials, read_trials, settled_trials

    run_dir = args.run_dir.resolve()
    plan, suite = verify_run(run_dir)
    concurrency = _admit(plan, suite, args.concurrency)
    _describe_plan(plan, suite, concurrency)
    planned = planned_trials(plan)
    log, rows = read_trials(run_dir)
    slots = classify_trials(rows, planned)
    slots.require_compatible()
    settled = settled_trials(slots.clean)
    pending = [key for key in planned if key not in settled]
    if not args.execute:
        _write(f"Dry run: {len(pending)} of {len(planned)} trials would run: {', '.join(pending) or 'none'}.")
        return 0
    return _finish(run_dir, concurrency, len(pending), rebuild_log=log is None)


def _parser(legacy_gate: ComparisonGate | None) -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="evals",
        description="Paired baseline and candidate evaluations.",
        epilog="Exit 0: completed (including a measured regression). Exit 1: refused. Exit 2: incomplete comparison or usage error.",
    )
    commands = parser.add_subparsers(dest="command", required=True)

    run = commands.add_parser(
        "run",
        help="plan a run; with --execute, run, grade, and compare it",
        description="Plan two treatments of the same cases. No trials run without --execute.",
        epilog=(
            "Cloud JSON fields: region, cluster, task_definition (family:revision), container, subnets, "
            "security_groups, assign_public_ip, bucket, prefix; optional max_tasks, max_task_seconds, poll_seconds "
            "and case_task_definitions (case id to family:revision). "
            'Bake the suite into the worker image with ENTRYPOINT ["evals"] and PAIRED_EVALS_SUITE set to '
            "its path. Use a private S3 prefix. Settings and references are recorded; never pass secrets."
        ),
    )
    run.add_argument("suite", type=Path, help="trusted Python module that defines `suite`")
    run.add_argument("--baseline", required=True, metavar="REF", help="reference of the baseline treatment")
    run.add_argument("--candidate", required=True, metavar="REF", help="reference of the candidate treatment")
    run.add_argument(
        "--set", action="append", default=[], metavar="KEY=VALUE", help="non-secret setting saved for both treatments"
    )
    run.add_argument("--baseline-set", action="append", default=[], metavar="KEY=VALUE", help="baseline setting")
    run.add_argument("--candidate-set", action="append", default=[], metavar="KEY=VALUE", help="candidate setting")
    run.add_argument("--cases", metavar="ID,ID", help="run only these cases")
    run.add_argument("--repeats", type=int, default=1, help="trials per case and treatment (default 1)")
    run.add_argument(
        "--concurrency",
        type=int,
        help="parallel trials (default: CPUs locally, all within cloud and suite limits remotely)",
    )
    run.add_argument(
        "--cloud",
        type=Path,
        metavar="CONFIG.json",
        help="use preconfigured ECS Fargate tasks and private S3 storage instead of local execution",
    )
    run.add_argument("--run-dir", type=Path, required=True, help="new private directory for the run")
    run.add_argument("--execute", action="store_true", help="run the trials; without it, only show the plan")
    run.set_defaults(handler=_run)

    resume = commands.add_parser("resume", help="run the failed and missing trials of a run")
    resume.add_argument("run_dir", type=Path)
    resume.add_argument(
        "--concurrency", type=int, help="parallel trials (default: CPUs locally, all within limits remotely)"
    )
    resume.add_argument("--execute", action="store_true", help="run the trials; without it, only list them")
    resume.set_defaults(handler=_resume)

    grade = commands.add_parser("grade", help="grade saved observations with the suite's current grader")
    grade.add_argument("run_dir", type=Path)

    compare = commands.add_parser("compare", help="compare the two treatments of a run from saved results")
    compare.add_argument("run_dir", type=Path)
    compare.add_argument("--grader", metavar="VERSION", help="use the grade of this grader version")
    compare.add_argument("--json", action="store_true", help="print the report as JSON")
    compare.set_defaults(handler=lambda args: _compare(args.run_dir.resolve(), args.grader, args.json, legacy_gate))

    worker = commands.add_parser("worker", help="ECS entry point for an image with PAIRED_EVALS_SUITE set")
    worker.add_argument("bucket")
    worker.add_argument("key")
    worker.set_defaults(handler=lambda args: run_worker(args.bucket, args.key) or 0)
    return parser


def main(argv: Sequence[str] | None = None, *, legacy_gate: ComparisonGate | None = None) -> int:
    """Runs the ``evals`` command and returns its exit status."""
    args = _parser(legacy_gate).parse_args(argv)
    if args.command != "worker":
        load_suite.cache_clear()
    try:
        if args.command == "grade":
            with _owner(args.run_dir.resolve()):
                return _grade(args.run_dir.resolve())
        if args.command == "resume" and args.execute:
            with _owner(args.run_dir.resolve()):
                return _resume(args)
        return args.handler(args)
    except EvalsError as error:
        sys.stderr.write(f"evals: {error}\n")
        return 1
