FROM public.ecr.aws/docker/library/debian:trixie-slim
LABEL org.opencontainers.image.source="https://github.com/wsauret/flywheel"
ENV LANG=C.UTF-8 HOME=/home/agent USER=agent SHELL=/bin/bash
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends \
    bubblewrap build-essential ca-certificates curl fd-find file git hostname jq less pkg-config procps \
    python3 python3-venv ripgrep s6 sudo unzip xz-utils zip \
    && rm -rf /var/lib/apt/lists/* && ln -s "$(command -v fdfind)" /usr/local/bin/fd
RUN useradd --create-home --shell /bin/bash agent \
    && echo 'agent ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/agent \
    && install -d -o agent -g agent /opt/flywheel /opt/flywheel/builds /opt/flywheel/builds/@BUILD@ \
    && git config --system safe.directory '*' \
    && git config --system user.name agent \
    && git config --system user.email agent@localhost

# The provider prevents privilege gains. Forward sudo requests to the root process instead.
COPY --chmod=755 <<'EOF' /usr/local/bin/sudo
#!/bin/bash
[ -S /run/sudo.sock ] && [ "$EUID" != 0 ] || exec /usr/bin/sudo "$@"
mapfile -d '' -t variables < <(env -0)
exec s6-sudo /run/sudo.sock -C "$PWD" "${variables[@]}" /usr/bin/sudo "$@"
EOF
COPY --chmod=755 <<'EOF' /opt/flywheel/start
#!/bin/bash
set -e
groups=/sys/fs/cgroup
if [[ -w $groups/cgroup.subtree_control ]] && grep -qw memory "$groups/cgroup.controllers"; then
  # The memory controller needs an empty parent. Keep the starter and every replacement host in host.
  mkdir -p "$groups/host" "$groups/commands"
  echo $$ > "$groups/host/cgroup.procs"
  echo +memory > "$groups/cgroup.subtree_control"
  total_kib=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)
  echo $((total_kib * 1024 - 1024**3)) > "$groups/commands/memory.max"
  # Linux checks both the destination and the common ancestor when a supervisor moves itself.
  chown agent "$groups/cgroup.procs" "$groups/commands/cgroup.procs"
fi
(
  # A sudo command inherits the server's group, not the caller's.
  if [[ -e $groups/commands/cgroup.procs ]]; then echo "$BASHPID" > "$groups/commands/cgroup.procs"; fi
  exec s6-ipcserver -a 0666 /run/sudo.sock s6-sudod env -i
) &
while :; do
  code=0
  setpriv --reuid=agent --regid=agent --init-groups /opt/flywheel/flywheel-machine "$(readlink -f /opt/flywheel/builds/current)/main.js" --port=@PORT@ || code=$?
  [ "$code" = 75 ] || exit "$code"
done
EOF

USER agent
RUN curl -fsSL --retry 3 https://github.com/oven-sh/bun/releases/download/bun-v@RUNTIME@/bun-linux-aarch64.zip -o /tmp/runtime.zip \
    && echo '@CHECKSUM@  /tmp/runtime.zip' | sha256sum --check --quiet \
    && unzip -qj /tmp/runtime.zip '*/bun' -d /tmp/runtime \
    && install /tmp/runtime/bun /opt/flywheel/flywheel-machine \
    && rm -r /tmp/runtime /tmp/runtime.zip
RUN --mount=type=bind,source=flywheel-tool-host.tgz,target=/tmp/host.tgz \
    tar -xzf /tmp/host.tgz -C /opt/flywheel/builds/@BUILD@ \
    && ln -s /opt/flywheel/builds/@BUILD@ /opt/flywheel/builds/current
COPY licenses/ /opt/flywheel/
WORKDIR /home/agent
EXPOSE @PORT@
USER root
CMD ["/opt/flywheel/start"]
