---
description: Use before a run that needs much memory, disk, or processor time, such as a container image build, to run it on the compute host.
related: flywheel-performance
---

# Compute Offload

Input: the heavy command and the checkout it runs on.

A clone can name a compute host: another machine with SSH and Docker that takes the heavy runs of every worktree. `git config --get flywheel.computeHost` prints its SSH name, and prints nothing when the clone has none. Without a host, run the command here.

## Choose the route

1. `bun run test`, `bun run lint`, `bun run check:evals`, and `bun run check:evals:integration` choose by themselves. A run of more than 20 test files, every lint run, and the checks of the Python eval package go to the host. When the host does not answer, they say so and run here. `--here` keeps a test or lint run on this machine, and the `:here` form of the two eval scripts does the same. In a checkout with a `private/` folder tests and lint always run here, because they also judge that folder and Git does not carry it.
2. Any other command that needs only the repository: `bun run offload <command...>`, such as `bun run offload bun run check:architecture`. It fails when the host does not answer; then decide whether this machine has room for the run.
3. A container image build, or another direct use of Docker: set `DOCKER_HOST=ssh://$(git config --get flywheel.computeHost)` for that command. The image stays on the host. A build sends its context there. A bind mount names a path of the host, not of this machine, so copy files with `docker cp` or build them into the image.

Keep these runs here: a check whose claim is about this operating system, `bun run test:perf`, which compares with a baseline of this machine, release and readiness gates, and any run that needs a login, a browser, or files that Git ignores.

## Know what ran

An offloaded command runs on Linux as an ordinary user, in a copy of the exact working state: `HEAD`, `origin/main`, and the staged, uncommitted, and new files. No other branch or tag is there. The copy goes when the command ends, so a formatter, a generator, or a report writer changes nothing here. The host's cache keeps Git objects, packages, and measured test durations. The first run on a new host sends the whole Git history and builds the image, which can take several minutes; a later run sends only what changed.

A test that passes here and fails there is evidence of a platform difference first. Run the one file here with its path, and compare with the Linux job of CI on the same commit, before you call the host the cause. A failure on Linux is a failure of the change, because Linux is a supported platform.

## Set up or repair a host

1. The host needs an SSH server that takes your key without a prompt, and a running Docker engine for Linux containers. `ssh <host> docker version` proves both. This machine needs the `docker` command, but no running engine. On Windows, Docker Desktop runs only while its user is signed in.
2. Name it once for the clone: `git config flywheel.computeHost <ssh host>`. `git config --unset flywheel.computeHost` turns offloading off.
3. When a run cannot start, read its first error. `docker --host ssh://<host> ps` lists the containers there; the names of offloaded runs start with `flywheel-offload-`. A container ends with the process that started it, so stop only one whose process is gone.
4. When the host's disk fills, `docker --host ssh://<host> system df` shows what holds the space. Remove only images that you built, the images `flywheel-compute` of older recipes, and the build cache. Removing the volume `flywheel-compute` is safe while no offloaded run is active, and makes the next run send everything again.

## Clean up

Remove each image that you built on the host when its last use is over. Report which machine a check ran on when the platform matters to the claim.
