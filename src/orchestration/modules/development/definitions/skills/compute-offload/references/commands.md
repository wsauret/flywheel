# Commands for the host

In the Flywheel repository, write `bun run offload` for `git offload`.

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

For recipes that declare their installation inputs, Flywheel reuses up to two prepared directories and refreshes the files before each run.

## Long runs

Start the run in a way that lets you do other work, read its output, and stop it. The output arrives as it is written. To stop the run, stop the local command: its container ends within seconds, also when the process is killed or the connection drops. Never use `docker run --detach` for work that an offload can do, because nothing ends such a container.

## Direct containers

- A build sends its context to the host, so keep the context small. The image stays there.
- A bind mount names a path of the host, not of this machine. Build files into the image, or use `docker cp`.
- A published port opens on the host. To reach it here: `ssh -N -L 8080:127.0.0.1:<port> <host>`, which holds the connection until you stop it.
- Use `--rm` and a name of your own. When the last use is over, remove the containers and images that you made. Never remove a volume, a container, or an image that you did not make, and never run a `prune` command.

## Read a difference

The host is Linux, and its processor can differ from this one. When a check passes here and fails there, run that one check here, then compare it with CI on the same commit, before you blame the host. The last digit of functions such as `Math.log` differs between processors, so a test on an exact floating-point limit can fail on one of them. State which machine a check ran on when the platform matters to the claim.

- `http2: server: error reading preface` while an image builds is noise of Docker over SSH.
- In a Flywheel chat, `find` skips folders such as `build` and `dist`. Use `/usr/bin/find` to look inside an unpacked archive.
