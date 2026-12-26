---
description: Use when the user invokes /cloud-agents setup to write or correct the script that prepares cloud machines.
attended: true
direct-output: Report directly in chat whether the machine image is ready. Name what the script installs and the check that proved it, or the step that still fails with its last error lines and what the person can do.
---

# Cloud Agents Setup

Make `.agents/setup` prepare a machine on which an agent can build and test this project, and get the machine image built from it.

The text after this method names two values: **FLYWHEEL**, the exact command that reaches the running Flywheel, and **ACCOUNT**, the AWS account that the person confirmed. Use both as given. Never use another `flywheel` program, another account number, or the AWS CLI.

## Limits

- Start at most 4 builds. Each one takes minutes and costs the person money, so correct everything that a log shows before the next build.
- Change only `.agents/setup`. When the project itself must change, tell the person what and why.
- Put no secret, token, or login in the script. A step that needs one is a step that the person decides about: leave it out and name it in the report.
- Leave the script as an ordinary change that the person can look at.

## The machine

- Debian 13 (trixie) on ARM64 (`aarch64`), with 2 GB of memory. A download must be a Linux ARM64 build.
- Bash runs the script, so it needs no executable permission. It runs as the user `agent`, whose home is `/home/agent`. `sudo` works without a password.
- The current directory is the project's root, with the tracked and the new files. Ignored files, such as `node_modules`, are not there.
- These exist already: `build-essential`, `ca-certificates`, `curl`, `fd`, `file`, `git`, `hostname`, `jq`, `less`, `pkg-config`, `procps`, `python3` with `venv`, `ripgrep`, `sudo`, `unzip`, `xz-utils`, and `zip`.
- An agent's commands find programs through the PATH of a login shell. Install into a directory that is on it, such as `/usr/local/bin`, or add the directory in `~/.profile`. The script itself does not read `~/.profile`, so set its own `PATH` too.
- The package lists of `apt` are not there. Run `sudo apt-get update` before `sudo apt-get install`.
- No service manager runs, and no process that the script starts stays.
- The script has 15 minutes. It runs once to make the image, a second time to check the image, and again on a machine whose dependency files changed.

## Method

1. Run `FLYWHEEL cloud-agents status`. When it names a failed build, run `FLYWHEEL cloud-agents log` and start from what the log shows.
2. Find what the project needs, from its own files: the version files of its languages, its lockfiles, its CI configuration, and its contributor guide. Take each version from the project, never from memory.
3. Write `.agents/setup`, or correct the one that is there:
   - Start with `#!/usr/bin/env bash` and `set -euo pipefail`.
   - Make each step repeatable: a second run on the same machine succeeds and is fast.
   - Install the system packages, then the language versions, then the project's dependencies from its lockfile.
   - Warm what a first build would download or compile, when it is quick.
   - End with a check that fails when the project cannot be worked on, such as the version of each tool and a fast build or type check.
4. Run `bash -n .agents/setup`. Do not run the script on this computer, because it installs programs.
5. Run `FLYWHEEL cloud-agents build --account ACCOUNT` and wait for its end, which can take many minutes. It prints the end of the log when the build fails.
6. When the build fails, find the first cause in the log, correct the script, and build again. When a build fails for the same cause twice, change the approach. When the failure is not the script's, such as a missing right or a limit of the AWS account, stop and report it.
