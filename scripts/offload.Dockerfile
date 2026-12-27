# The Linux machine that `bun run offload` runs a command in. The volume at
# /cache outlives the containers: Git objects, package caches, and the measured
# test durations. The header of offload.ts states what the labels do.
ARG BUN_VERSION
FROM ghcr.io/astral-sh/uv:0.13.7@sha256:96f40d3904aad8d0bd010539001d36c8e2188b981e1334471a90c4a1d93bb490 AS uv
FROM oven/bun:${BUN_VERSION}-debian
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git jq procps python3 tmux unzip \
    && rm -rf /var/lib/apt/lists/*
COPY --from=uv /uv /usr/local/bin/uv
RUN mkdir /cache /work \
    && chown bun:bun /cache /work
USER bun
# Docker fills a new volume from this folder.
RUN mkdir /cache/flywheel /home/bun/.cache \
    && ln -s /cache/flywheel /home/bun/.cache/flywheel
ENV BUN_INSTALL_CACHE_DIR=/cache/bun \
    UV_CACHE_DIR=/cache/uv \
    UV_LINK_MODE=copy \
    UV_PYTHON_INSTALL_DIR=/cache/python
WORKDIR /work
# The checkout shares a volume with the Bun cache. Do not hardlink writable packages to that cache.
LABEL flywheel.prepare="bun install --frozen-lockfile --backend=copyfile"
LABEL flywheel.inputs="package.json relay/package.json vscode/package.json website/package.json webview/package.json bun.lock bun.lockb bunfig.toml .npmrc scripts/patch-deps.ts"
