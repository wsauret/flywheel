---
description: Use before you run a build, a test suite, a type check, a script that computes, or a container. Cloud agents run commands directly. On the project's computer, use the configured compute host.
---

# Compute Offload

**On a cloud machine, run the command directly. Skip the rest of this guide.** This applies when the runtime reminder says your commands run on a different computer from the model client. Use the project's normal build and test commands. Do not use a compute host, set up another connection, or ask the parent to run the check. If a check needs a specific device, report that requirement to the parent.

**On the project's computer, offload commands, not agents.** This applies to the main chat and to any subagent or workflow agent running there.

`git config --get flywheel.computeHost` prints the compute host of this clone: another machine with SSH and Docker. When it prints nothing, run the command here and stop reading.

**When the clone names a host, processing goes there by default.** Many chats share this machine, and each build or test run slows all of them. This machine keeps edits, Git, small reads and searches, a check that ends in a few seconds, and the exceptions below.

## Send a command

`git offload <command...>` runs a command on the host, from the clone or any of its worktrees. In the Flywheel repository the same command is `bun run offload <command...>`.

The command starts at the top of a Linux copy of your exact working state: `HEAD`, `origin/main`, and the staged, uncommitted, and new files, with the packages installed. You need no installed packages here. The exit code and both output streams come back. The container exits after the command. For recipes that declare their installation inputs, Flywheel reuses up to two prepared directories and refreshes the files before each run. A formatter or generator changes nothing here unless you bring its output back.

| Work | Command | Know |
|---|---|---|
| A check, build, or test | `git offload <command...>` | Each launch pays for the connection and container. Join related checks in one run: `git offload sh -c 'first; second'` |
| A scratch script | `git offload <interpreter> - < probe.py` | It runs from the top of the repository |
| Python with packages | `git offload uv run --with httpx python - < probe.py` | Needs `uv` in the image |
| Files that Git ignores, or other input | `tar -cz -C in . \| git offload sh -c 'mkdir /tmp/in && tar -xz -C /tmp/in && ls /tmp/in'` | Never send a credential or an `.env` file |
| A result file | `git offload sh -c '<build> >&2 && cat out.tgz' > out.tgz` | Only the result may go to stdout, so send every log to stderr |
| Files that a tool changed | `git offload sh -c 'git add -A; t=$(git write-tree); <tool> >&2; git add -A; git diff --cached --binary $t' \| git apply` | Brings back only what the tool changed |
| An image build or another container | `DOCKER_HOST=ssh://$(git config --get flywheel.computeHost) docker <command>` | See "Direct containers" |

- Your variables do not travel. Set them in the command: `git offload env NAME=value <command>`.
- The command reads the input that you pipe or redirect. Inside a `while read` loop, add `</dev/null`, or the first run consumes the list.
- Two runs go at a time, for all repositories and chats of this machine. A later run prints which run it waits for. Let it wait, and do not start it again.
- When the host does not answer, the command fails and names the host. Tell the person that the host is off, and run here only what cannot wait.

## Long runs

Start the run in a way that lets you do other work, read its output, and stop it. The output arrives as it is written. To stop the run, stop the local command: its container ends within seconds, also when the process is killed or the connection drops. Never use `docker run --detach` for work that an offload can do, because nothing ends such a container.

## Direct containers

- A build sends its context to the host, so keep the context small. The image stays there.
- A bind mount names a path of the host, not of this machine. Build files into the image, or use `docker cp`.
- A published port opens on the host. To reach it here: `ssh -N -L 8080:127.0.0.1:<port> <host>`, which holds the connection until you stop it.
- Use `--rm` and a name of your own. When the last use is over, remove the containers and images that you made. Never remove a volume, a container, or an image that you did not make, and never run a `prune` command.

## Keep here

- A check whose claim is about this operating system, its processor, or its desktop.
- Anything that needs a login, a keychain, or a secret.
- A measurement that is compared with a baseline of this machine.
- The installed programs and running services of the person.

Work that stays here still costs the other chats. A package install in each new worktree writes a large file tree that the system then indexes: skip it when every check runs on the host. Stop each local server, browser, and container as soon as its use is over.

## Read a difference

The host is Linux, and its processor can differ from this one. When a check passes here and fails there, run that one check here, then compare it with CI on the same commit, before you blame the host. The last digit of functions such as `Math.log` differs between processors, so a test on an exact floating-point limit can fail on one of them. State which machine a check ran on when the platform matters to the claim.

- `http2: server: error reading preface` while an image builds is noise of Docker over SSH.
- In a Flywheel chat, `find` skips folders such as `build` and `dist`. Use `/usr/bin/find` to look inside an unpacked archive.

## Flywheel repository only

| Work | Command |
|---|---|
| Lint, or the whole unit suite | `bun run lint`, `bun run test`: they go to the host by themselves |
| Type check | `bun run offload bun run lint:tsc` |
| Unit tests | `bun run offload bun run test <paths>`, `bun run offload bun run test --related` |
| One integration file | `bun run offload bun test --conditions=browser <path>` |
| Architecture gate | `bun run offload bun run check:architecture` |
| Python eval package | `bun run check:evals`, `bun run check:evals:integration`: they go by themselves |
| TypeScript probe that imports `./src/...` | `bun run offload bun --env-file=.env.test run - < probe.ts` |
| macOS app | `bun run offload sh -c 'bun run scripts/build-binary.ts --target=bun-darwin-arm64 >&2 && cat dist/flywheel-darwin-arm64.tar.gz' > app.tgz` |
| Linux app | `bun run offload sh -c 'bun run build:binary:linux-x64 >&2 && cat dist/flywheel-linux-x64.tar.gz' > app.tgz` |

- By itself, `bun run test` sends only a run of more than 20 test files. A smaller run stays here and needs `bun install`, so name `offload` for it. When the host does not answer, the commands that go by themselves say so and run here. `--here` keeps a test or lint run on this machine, and the `:here` form does the same for the eval scripts.
- In a checkout with a `private/` folder, `bun run test` and `bun run lint` always run here, because they also judge that folder and Git does not carry it. Run them in a worktree instead.
- The macOS app needs no further signature. Its archive unpacks to `flywheel-darwin-arm64/`, which holds `install.sh` and the executable `build/flywheel-bin`.
- The Linux app draws its first screen in `tmux` there, without a login. Send this script with `bun run offload bash -s < screen.sh`:

```bash
set -e
export LANG=C.UTF-8 HOME=/tmp/home FLYWHEEL_NO_MODIFY_PATH=1 FLYWHEEL_TEST_SUPPRESS_AUTO_DIALOGS=1
mkdir -p $HOME && git init -q /tmp/project
bun run build:binary:linux-x64 >&2
(cd dist/flywheel-linux-x64 && ./install.sh >&2)
tmux new-session -d -s app -x 120 -y 40 -c /tmp/project $HOME/.local/bin/flywheel
sleep 12
tmux capture-pane -p -t app
```

These stay here: `ios-uat`, because the iOS Simulator needs macOS; `flywheel-uat`, `webview-uat`, and `vscode-uat`, because they use the logins of this machine and the image has no browser; `bun run test:perf`; the integration modes that call a provider; and the release and readiness gates.

## Set up or repair

A host needs an SSH server that takes your key without a prompt, and a running Docker engine for Linux containers. `ssh <host> docker version` proves both. This machine needs the `docker` command, but no engine. On Windows, Docker Desktop runs only while its user is signed in.

1. Name the host once for the clone: `git config flywheel.computeHost <ssh host>`. Add `--unset` to turn offloading off. The Flywheel repository needs nothing more.
2. In another repository, write an image recipe at a path that Git ignores, and name it: `git config flywheel.computeRecipe <absolute path of the Dockerfile>`. The header of `scripts/offload.ts` in the Flywheel clone states what a recipe must hold, how its label `flywheel.prepare` installs the packages, how its optional `flywheel.inputs` label enables reuse, and how `flywheel.run` adds `docker run` arguments. A recipe that mounts the Docker socket of the host, or asks for `--privileged`, gives every command in it control of the host's Docker.
3. There, add the command: `git config alias.offload "!bun --no-env-file '<Flywheel clone>/scripts/offload.ts'"`. Name the clone, not a worktree, because a worktree goes away.
4. Prove it: `git offload git status --short` prints your uncommitted files. The first run builds the image and sends the whole history, which can take some minutes.

When a run cannot start, read its first error. `docker --host ssh://<host> ps` lists the containers, and `docker --host ssh://<host> system df` shows what fills the disk. The number after `flywheel-offload-` in a container's name is the process that owns it here: remove such a container only when that process is gone. Each repository has one cache volume, `flywheel-compute` for Flywheel and `flywheel-compute-<folder of the clone>` for another. Only when the person asks to free that space, and no offload runs, remove it: the next run sends everything again.