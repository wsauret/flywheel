# /// script
# requires-python = ">=3.11"
# dependencies = ["gepa==0.1.4"]
# ///
"""Run the bundled optimizer with the local benchmark as its default adapter."""

import argparse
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
    options = argparse.ArgumentParser(add_help=False, allow_abbrev=False)
    options.add_argument('--reviewer', action='store_true')
    options.add_argument('--included-chatgpt', action='store_true')
    args, rest = options.parse_known_args(argv)

    def invoke(request, directory, adapter):
        if not (args.reviewer or args.included_chatgpt):
            return native(request, directory, adapter)
        if adapter:
            options.error('Native routing options do not apply to an external adapter')
        profile = os.getenv('FLYWHEEL_AUTH_PROFILE', '').strip()
        if not profile:
            options.error('A restricted plan needs FLYWHEEL_AUTH_PROFILE')
        if args.reviewer:
            request['persona'] = 'reviewer-code-quality'
        request['includedChatGPT'] = True
        response = native(request, directory, adapter)
        if request['action'] == 'plan':
            return dict(response, requireApprovalId=True, controlAlarms=args.reviewer, profile=profile)
        if response.get('billedUsd') != 0 or response.get('tokens') is None:
            raise RuntimeError('Included trial did not verify zero billing and token usage')
        return response

    return driver['main'](rest, invoke=invoke, default_results=native_results, default_model='gpt-6-luna')


if __name__ == '__main__':
    main()
