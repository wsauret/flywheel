import { redactSecrets } from "../../../../infra/redact-secrets.js"
import { SERVICE_NAMES } from "../../../app-service/account/installation/account-service-registration.js"
import type { MachineSetupHost } from "../../../module-contract/cli-contribution.js"
import { shellQuoted } from "../terminal/ssh-run.js"

// Visit directories before their children: a nested .envrc can load its parent
// with source_up. Neither stream is safe to show. A zero status belongs to
// the child, even when the environment returned early for a missing input.
const LOAD_ENVIRONMENTS = String.raw`
for dir do
  [ -f "$dir/.envrc" ] || continue
  (
    cd "$dir" || exit 1
    if direnv allow . >/dev/null 2>&1; then
      printf '%s\n' "$dir/.envrc: allowed." >&2
    else
      printf '%s\n' "$dir/.envrc: direnv allow failed." >&2
      exit 1
    fi
    if direnv exec . true >/dev/null 2>&1; then
      printf '%s\n' "$dir/.envrc: loaded." >&2
    else
      printf '%s\n' "$dir/.envrc: direnv exec failed. Run it in this folder to see why." >&2
    fi
  )
done`

const LOGIN_PATH = 'export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:$PATH"'

/** Run the repository's commands. Only a successful service restart requires
 *  a new presence check. A tool failure leaves the other setup steps usable. */
export async function installRepositoryTools(host: MachineSetupHost, root: string): Promise<boolean> {
  let restarted = false
  const run = await host.start(repositoryToolsCommand(root), {
    output: (line) => { if (line === "flywheel-setup restarted") restarted = true },
    say: (line) => host.error(redactSecrets(line)),
  })
  try {
    if (await run.exited !== 0) host.error("The machine could not finish installing the repository's tools.")
    return restarted
  } finally {
    await run.end()
  }
}

/** SSH supplies the repository root. By hand, "." can be a nested project.
 *  Reports each step on stderr and continues after tool failures. Only a
 *  successful restart tells setup on stdout to wait for the machine again. */
export function repositoryToolsCommand(root: string): string {
  const script = String.raw`
root=$1
if [ "$root" = . ]; then root=$(git rev-parse --show-toplevel) || exit 1; fi
cd "$root" || exit 1
say() { printf '%s\n' "$1" >&2; }
step() {
  label=$1; shift
  if result=$("$@" 2>&1 >/dev/null); then
    say "$label: done."
  else
    say "$label: failed."
    if [ -n "$result" ]; then printf '%s\n' "$result" | tail -n 5 >&2; fi
    return 1
  fi
}
install_mise() {
  installer=$(curl -fsSL https://mise.run) && printf '%s\n' "$installer" | sh
}
project_files() {
  find . \( -name .git -o -name .flywheel -o -name node_modules -o -name .venv \) -prune -o "$@"
}

${LOGIN_PATH}
tools=no
if [ -f mise.toml ] || [ -f .mise.toml ] || [ -f .tool-versions ]; then tools=yes; fi
envrc=$(project_files -type f -name .envrc -print -quit)
if [ "$tools" = no ] && [ -z "$envrc" ]; then
  say "No mise tools or .envrc files in this project."
  exit 0
fi
if [ "$tools" = yes ] || ! command -v direnv >/dev/null; then
  if command -v mise >/dev/null; then
    say "mise: already installed."
  else
    step "Install mise" install_mise || tools=no
  fi
fi
if [ "$tools" = yes ]; then
  step "mise trust" mise trust && step "mise install" mise install
fi
if [ -n "$envrc" ]; then
  if command -v direnv >/dev/null; then
    say "direnv: already installed."
  elif command -v mise >/dev/null; then
    step "Install direnv" mise use -g direnv@latest
  else
    say "Could not install direnv without mise."
  fi
  if command -v direnv >/dev/null; then
    project_files -type d -exec sh -c ${shellQuoted(LOAD_ENVIRONMENTS)} sh {} +
  fi
fi
if [ "$tools" = no ]; then
  case "$(command -v direnv)" in
    "$HOME/.local/share/mise/shims/direnv"|"$HOME/.local/bin/direnv") ;;
    *) exit 0 ;;
  esac
fi

case "$(uname -s)" in
  Darwin) set -- launchctl kickstart -k "gui/$(id -u)/${SERVICE_NAMES.installed.launchd}" ;;
  Linux)
    if [ -z "$XDG_RUNTIME_DIR" ]; then export XDG_RUNTIME_DIR="/run/user/$(id -u)"; fi
    set -- systemctl --user restart ${SERVICE_NAMES.installed.systemdUnit} ;;
  *) say "Add the mise shims to your login PATH and restart Flywheel."; exit 0 ;;
esac
line='${LOGIN_PATH}'
case "$SHELL" in
  */bash)
    profile="$HOME/.bash_profile"
    for file in "$profile" "$HOME/.bash_login" "$HOME/.profile"; do
      if [ -f "$file" ]; then profile=$file; break; fi
    done ;;
  */zsh) profile="$HOME/.zprofile" ;;
  */fish)
    profile="$HOME/.config/fish/config.fish"
    mkdir -p "$HOME/.config/fish" || exit 1
    line='set -gx PATH $HOME/.local/share/mise/shims $HOME/.local/bin $PATH' ;;
  */sh|*/dash|*/ksh|'') profile="$HOME/.profile" ;;
  *) say "Add ~/.local/share/mise/shims and ~/.local/bin to the login PATH for $SHELL, then run $*."; exit 0 ;;
esac
pending="$HOME/.flywheel/setup-restart-pending"
if [ -f "$profile" ] && grep -Fqx "$line" "$profile"; then
  say "The login PATH already includes the mise shims."
  [ -d "$pending" ] || exit 0
else
  mkdir -p "$pending" || exit 1
  printf '\n%s\n' "$line" >> "$profile" || exit 1
  say "Added the mise shims to the login PATH in $profile."
fi
if step "$*" "$@"; then
  rmdir "$pending"
  echo 'flywheel-setup restarted'
fi`
  return `sh -c ${shellQuoted(script)} sh ${shellQuoted(root)}`
}
