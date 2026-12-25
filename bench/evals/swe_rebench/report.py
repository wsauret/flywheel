"""Run the package's own scorer on the test log and restate its report as the CTRF file that grader.py reads."""

import json
import sys
from pathlib import Path

TESTS = Path(__file__).resolve().parent
LOGS = Path("/logs/verifier")

# The worker installs the tests as flat files, so the scorer's package comes as one archive.
sys.path[:0] = [str(TESTS), str(TESTS / "swan.zip")]
import swan_log_parsers  # noqa: E402

sys.argv = ["swan_log_parsers.py", "score"]
try:
    swan_log_parsers.main()
except SystemExit as verdict:
    # The scorer exits 1 for a task that is not solved.
    if verdict.code not in (0, 1):
        raise
report = json.loads((LOGS / "report.json").read_bytes())
statuses = {**report["fail_to_pass"], **report["pass_to_pass"]}
# A test that the log does not name stays out of this file. grader.py counts it as failed and says that it is missing.
tests = [{"name": name, "status": status.lower()} for name, status in statuses.items() if status != "NOT_FOUND"]
(LOGS / "source-ctrf.json").write_text(json.dumps({"results": {"tests": tests}}))
