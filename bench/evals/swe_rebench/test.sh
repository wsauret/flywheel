#!/bin/bash
# Verifier entrypoint of every converted SWE-rebench package. It applies the patches as the other cases do, runs the
# package's own build and test commands in /app, and scores their log with the package's own parser. As in the source,
# the exit codes of the two commands never decide.
set -uo pipefail
# Not every task image has a Python.
python=/opt/evals/bin/python
"$python" -I /tests/grader.py prepare || exit $?
[ -f /logs/verifier/reward.json ] && exit 0  # The submitted patch did not apply.
bash /tests/build_command.sh &> /logs/verifier/build.log
bash /tests/test_command.sh &> /logs/verifier/test.log
"$python" -I /tests/report.py || exit $?
"$python" -I /tests/grader.py grade
