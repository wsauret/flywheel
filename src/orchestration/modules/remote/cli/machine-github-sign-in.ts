import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { parseRepository } from "../../../../protocol/git/repository-reference.js"
import { shellQuoted, type SshCommand, type SshRunner, type SshTerminal } from "../terminal/ssh-run.js"

/** What the GitHub sign-in reads of the setup terminal. */
export interface GitHubSignInTerminal {
  readonly print: (line: string) => void
  /** Whether a person can answer at this terminal. Without one, the sign-in
   *  waits for GitHub alone. */
  readonly interactive: boolean
  readonly prompt: (question: string, options?: { readonly signal?: AbortSignal }) => Promise<string>
  /** Opens a page in this computer's browser, and resolves whether the browser took it. */
  readonly openUrl: (url: string) => Promise<boolean>
  readonly runSsh: SshRunner
  /** Answers a question that SSH asks, as the pairing run does. */
  readonly askSsh: SshTerminal["ask"]
}

export type GitHubSignIn =
  | { readonly kind: "signed in" }
  /** The machine was signed in before; git there now uses that sign-in. */
  | { readonly kind: "already"; readonly account: string | undefined }
  | { readonly kind: "failed"; readonly reason: string }

/** The word that starts each line the machine command writes for setup. */
const MARKER = "flywheel-github"
/** The one page this computer opens, whatever address the machine's output names. */
const DEVICE_PAGE = "https://github.com/login/device"
/** The code in either line of `gh`: `First copy your one-time code: ABCD-1234`
 *  when it could not copy the code, or `One-time code (ABCD-1234) copied to
 *  clipboard` when it could. */
const ONE_TIME_CODE = /one-time code(?:: | \()(\S+?)\)?(?:\s|$)/i
/** The form of a code that GitHub's device page takes. */
const DEVICE_CODE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/

/** Whether `repository`, as a person typed it, is cloned from GitHub over
 *  https, which is the only way a GitHub sign-in of `gh` gives git access.
 *  A GitHub address over SSH uses the machine's SSH key instead. */
export function clonesFromGitHub(repository: string): boolean {
  try {
    const url = new URL(parseRepository(repository).url)
    return url.protocol === "https:" && url.hostname.toLowerCase() === "github.com"
  } catch {
    return false
  }
}

/** Signs the machine in to GitHub over the person's SSH command `ssh`: the
 *  machine gets GitHub's `gh` program when it has none, `gh` signs in with a
 *  one-time code that this computer shows and approves in its browser, and
 *  git on the machine then uses that sign-in. The machine gets its own grant:
 *  no token of this computer is read or sent (PI-REMOTE-039). With a terminal, the person
 *  can stop the wait with Enter or Ctrl+C. Rejects when SSH asked a question
 *  that nobody answered. */
export async function signInToGitHub(ssh: SshCommand, machine: string, terminal: GitHubSignInTerminal): Promise<GitHubSignIn> {
  let code: string | undefined
  let result: GitHubSignIn | undefined
  let afterClipboard = false
  const device = Promise.withResolvers<void>()
  const output = (line: string): void => {
    const [marker, kind, account] = line.trim().split(/\s+/)
    if (marker !== MARKER) return
    if (kind === "signed-in") result = { kind: "signed in" }
    if (kind === "already") result = { kind: "already", account }
  }
  const say = (line: string): void => {
    // The indented line under a failed clipboard copy is the reason it failed.
    const continued = afterClipboard && /^\s/.test(line)
    afterClipboard = continued || /clipboard/i.test(line)
    const shown = ONE_TIME_CODE.exec(line)?.[1]
    if (shown !== undefined) {
      if (DEVICE_CODE.test(shown)) code = shown
      return
    }
    if (line.includes(DEVICE_PAGE)) {
      terminal.print(code === undefined ? `To sign ${machine} in to GitHub, open ${DEVICE_PAGE}.` : `To sign ${machine} in to GitHub, enter the code ${code} at ${DEVICE_PAGE}.`)
      void terminal.openUrl(DEVICE_PAGE).catch(() => false)
      device.resolve()
      return
    }
    // `gh` cannot reach a clipboard on the machine, and the code is shown here.
    if (afterClipboard) return
    terminal.print(line)
  }
  let run: Awaited<ReturnType<SshRunner>>
  try {
    run = await terminal.runSsh({ words: [...ssh.words, gitHubSignInCommand()], env: ssh.env }, { output, say, ask: terminal.askSsh })
  } catch (cause) {
    return { kind: "failed", reason: errorMessage(cause) }
  }
  const waiting = new AbortController()
  // A wait that the prompt ends because the sign-in ended first never settles.
  const left = terminal.interactive
    ? device.promise
        .then(() => terminal.prompt("Approve the GitHub code in the browser (Enter: skip) ", { signal: waiting.signal }))
        .then(() => "left" as const, () => waiting.signal.aborted ? new Promise<never>(() => {}) : "left" as const)
    : new Promise<never>(() => {})
  try {
    const ended = await Promise.race([run.exited, left])
    if (ended === "left") return { kind: "failed", reason: "The GitHub sign-in stopped." }
    if (ended === 0 && result !== undefined) return result
    return { kind: "failed", reason: `${machine} did not finish the GitHub sign-in.` }
  } finally {
    waiting.abort()
    await run.end()
  }
}

/** The command SSH runs on the machine, as one argument for the machine's
 *  login shell. It finds `gh` on the PATH or in `~/.local/bin`; on Linux,
 *  when there is none, it installs GitHub's latest official release there,
 *  with no sudo, after it checks the download against the release's
 *  checksums. A machine that is signed in already keeps its sign-in. Every
 *  message goes to the error output, and the output holds only the result
 *  line for setup. */
function gitHubSignInCommand(): string {
  const lines = [
    `fail() { echo "$1" >&2; exit 1; }`,
    `gh=$(command -v gh || true)`,
    `if [ -z "$gh" ] && [ -x "$HOME/.local/bin/gh" ]; then gh="$HOME/.local/bin/gh"; fi`,
    `if [ -z "$gh" ]; then`,
    `  case "$(uname -s)/$(uname -m)" in`,
    `    Linux/x86_64) arch=amd64 ;;`,
    `    Linux/aarch64|Linux/arm64) arch=arm64 ;;`,
    `    *) fail "This machine needs GitHub's gh program to sign in to GitHub. Install it there from https://cli.github.com, then try again." ;;`,
    `  esac`,
    `  latest=$(curl -fsS -o /dev/null -w '%{redirect_url}' https://github.com/cli/cli/releases/latest) || fail "The machine could not find the latest release of GitHub's gh program."`,
    `  tag=\${latest##*/}`,
    `  version=\${tag#v}`,
    `  case "$version" in [0-9]*.[0-9]*) ;; *) fail "The machine could not find the latest release of GitHub's gh program." ;; esac`,
    `  archive="gh_\${version}_linux_\${arch}"`,
    `  echo "Installing GitHub's gh $version in ~/.local/bin on this machine..." >&2`,
    `  dir=$(mktemp -d) || fail "The machine could not make a temporary folder for GitHub's gh program."`,
    `  trap 'rm -rf "$dir"' EXIT`,
    `  base="https://github.com/cli/cli/releases/download/$tag"`,
    `  curl -fsSL -o "$dir/$archive.tar.gz" "$base/$archive.tar.gz" && curl -fsSL -o "$dir/checksums.txt" "$base/gh_\${version}_checksums.txt" || fail "The machine could not download GitHub's gh program."`,
    `  want=$(awk -v file="$archive.tar.gz" '$2 == file { print $1 }' "$dir/checksums.txt")`,
    `  have=$(sha256sum "$dir/$archive.tar.gz" | awk '{ print $1 }')`,
    `  [ -n "$want" ] && [ "$want" = "$have" ] || fail "The download of GitHub's gh program does not match its checksum, so the machine did not install it."`,
    `  tar -xzf "$dir/$archive.tar.gz" -C "$dir" && mkdir -p "$HOME/.local/bin" && cp "$dir/$archive/bin/gh" "$HOME/.local/bin/gh" && chmod 755 "$HOME/.local/bin/gh" || fail "The machine could not install GitHub's gh program in ~/.local/bin."`,
    `  gh="$HOME/.local/bin/gh"`,
    `fi`,
    `if "$gh" auth status --hostname github.com >/dev/null 2>&1; then`,
    `  "$gh" auth setup-git --hostname github.com >&2 || fail "The machine could not set git to use its GitHub sign-in."`,
    `  echo "${MARKER} already $("$gh" api user --jq .login 2>/dev/null || true)"`,
    `  exit 0`,
    `fi`,
    `"$gh" auth login --hostname github.com --git-protocol https --web >&2 || fail "The GitHub sign-in did not finish."`,
    `"$gh" auth setup-git --hostname github.com >&2 || fail "The machine could not set git to use its GitHub sign-in."`,
    `echo "${MARKER} signed-in"`,
  ]
  return `sh -c ${shellQuoted(lines.join("\n"))}`
}
