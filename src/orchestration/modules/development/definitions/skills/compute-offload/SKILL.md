---
description: Use on the project's computer before you run a build, a test suite, a type check, a script that computes, or a container. On a cloud machine, run commands directly and do not load this.
---

# Compute Offload

**On a cloud machine, run the command directly and stop reading.** You are on one when the runtime reminder says that your commands run on a different computer from the model client. Use no compute host there. When a check needs a specific device, report that to your parent.

**On the project's computer, run `git config --get flywheel.computeHost`.** When it prints nothing, run the command here and stop reading. When it prints a host, builds, tests, type checks, and computing scripts go to that host, because many chats share this machine.

Put `git offload` before the command, from the clone or any of its worktrees: `git offload <command...>`. In the Flywheel repository, write `bun run offload <command...>`.

- The command runs in a Linux copy of your exact working state, uncommitted and new files included, with the packages installed. Its output and exit code come back.
- Files that it writes there do not come back. Files that Git ignores and your environment variables do not go there.
- Join related checks in one run: `git offload sh -c 'first; second'`.
- A run can wait for an earlier one. Let it wait, and do not start it again. To stop a run, stop the local command.
- When the host does not answer, tell the person that it is off, and run here only what cannot wait.

Keep here: edits, Git, small reads, a check that ends in a few seconds, anything that needs a login or a secret, a check or measurement about this machine, and the person's installed programs and running services. Skip a package install when every check runs on the host. Stop each local server, browser, and container when its use is over.

Read one file with `action:"resource"` before you do its work:

- `references/commands.md`: send input or ignored files, bring a file or a tool's edits back, use `docker` on the host, or explain a check that passes here and fails there.
- `references/flywheel.md`: run a check, a probe, or an app build of the Flywheel repository.
- `references/setup.md`: set up a host or a repository, or repair a run that cannot start.