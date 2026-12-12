# /// script
# requires-python = ">=3.11"
# dependencies = ["gepa==0.1.4"]
# ///
"""Run the bundled optimizer with the local benchmark as its default adapter."""

import os
from pathlib import Path
from runpy import run_path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
RESULTS = HERE / 'results'
# Load the standalone script without creating bytecode in the skill package.
driver = run_path(str(ROOT / 'src/orchestration/modules/experiments/definitions/skills/prompt-optimization/optimize.py'))
load = driver['load']


def native(request, directory, adapter):
    if adapter:
        return driver['external'](request, directory, adapter)
    return driver['exchange'](request, directory, ['bun', '--conditions=browser', 'run', 'bench/prompt/native.ts'], cwd=ROOT)


def native_results(parser):
    if not os.getenv('FLYWHEEL_AUTH_PROFILE', '').strip():
        parser.error('Set FLYWHEEL_AUTH_PROFILE for a native run')
    return RESULTS


def main(argv=None):
    return driver['main'](argv, invoke=native, default_results=native_results, default_model='gpt-6-luna')


if __name__ == '__main__':
    main()
