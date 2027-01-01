# Set up or repair a host

A host needs an SSH server that takes your key without a prompt, and a running Docker engine for Linux containers. `ssh <host> docker version` proves both. This machine needs the `docker` command, but no engine. On Windows, Docker Desktop runs only while its user is signed in.

1. Name the host once for the clone: `git config flywheel.computeHost <ssh host>`. Add `--unset` to turn offloading off. The Flywheel repository needs nothing more.
2. In another repository, write an image recipe at a path that Git ignores, and name it: `git config flywheel.computeRecipe <absolute path of the Dockerfile>`. The header of `scripts/offload.ts` in the Flywheel clone states what a recipe must hold, how its label `flywheel.prepare` installs the packages, how its optional `flywheel.inputs` label enables reuse, and how `flywheel.run` adds `docker run` arguments. A recipe that mounts the Docker socket of the host, or asks for `--privileged`, gives every command in it control of the host's Docker.
3. There, add the command: `git config alias.offload "!bun --no-env-file '<Flywheel clone>/scripts/offload.ts'"`. Name the clone, not a worktree, because a worktree goes away.
4. Prove it: `git offload git status --short` prints your uncommitted files. The first run builds the image and sends the whole history, which can take some minutes.

When a run cannot start, read its first error. `docker --host ssh://<host> ps` lists the containers, and `docker --host ssh://<host> system df` shows what fills the disk. The number after `flywheel-offload-` in a container's name is the process that owns it here: remove such a container only when that process is gone. Each repository has one cache volume, `flywheel-compute` for Flywheel and `flywheel-compute-<folder of the clone>` for another. Only when the person asks to free that space, and no offload runs, remove it: the next run sends everything again.
