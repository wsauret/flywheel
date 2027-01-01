# Flywheel repository commands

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
