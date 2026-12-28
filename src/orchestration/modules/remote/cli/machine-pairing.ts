import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { LINGER_NOTICE_PREFIX, lingerNotice } from "../../../../protocol/client/copy/process-initiation-copy.js"
import { bootstrapInstallerUrl } from "../../../../protocol/installation.js"
import type { MachinePicker, RemoteRuntimeSummary } from "../../../../protocol/modules/remote/machine-picker.js"
import { pairingRuntimeId, parsePairingCodeUrl } from "../../../../protocol/modules/remote/relay-protocol.js"
import type { CliCommandContext } from "../../../module-contract/cli-contribution.js"
import type { ReleaseSide } from "../../../module-contract/terminal-remote.js"
import { shellQuoted, type SshCommand, type SshRun, type SshRunner, type SshTerminal } from "../terminal/ssh-run.js"
import { presenceSettled } from "../terminal/terminal-remote.js"

/** The relay client as setup uses it: the machine picker, which it ends. */
export type SetupClient = MachinePicker & { close(): void }

/** This computer's terminal and release, as the pairing uses them. */
export interface PairingSteps {
  /** Shows one line. The machine and SSH write much of what setup shows, so
   *  the terminal strips control characters from it. */
  readonly print: (line: string) => void
  readonly error: (line: string) => void
  /** Whether a person can answer questions on this terminal. Without one,
   *  setup asks nothing: a flag or a default answers each question, and a
   *  question with neither stops setup. */
  readonly interactive: boolean
  /** Resolves with the trimmed answer, or with `trim: false` the answer as
   *  typed, and rejects when the person presses Ctrl+C, input ends, or
   *  `signal` aborts. */
  readonly prompt: CliCommandContext["prompt"]
  /** This computer's release, which the machine gets and must not pass. */
  readonly release: ReleaseSide
  /** The repository whose public installer installs releases, or undefined
   *  for a build that names none, such as a local install or a source run. */
  readonly repository: string | undefined
  readonly runSsh: SshRunner
}

export const SSH_EXAMPLE = "ssh ubuntu@203.0.113.7"
const SSH_KEY_EXAMPLE = "ssh -i ~/.ssh/key.pem ubuntu@203.0.113.7"
const LINGER_RESULT = "Lingering: "

/** Where the installer puts the command on the machine, which a command
 *  over SSH reaches with no PATH setup. */
const MACHINE_FLYWHEEL = "$HOME/.local/bin/flywheel"

/** This computer's release as the machine's installer takes it. */
interface Installer {
  readonly version: string
  readonly repository: string
}

/** How often setup uses the link that the machine showed over SSH, and the
 *  pause between two attempts. A relay that is briefly away must not cost the
 *  person the clone, which needs the SSH command that already works. */
const PAIRING_ATTEMPTS = 3
const PAIRING_PAUSE_MS = 1_000

/** The machine setup paired with, and the SSH command that reached it in this run. */
interface PairedMachine {
  readonly runtimeId: string
  readonly ssh?: SshCommand
}

/** A source run can pair with a prepared machine but cannot install a new one. */
export function machineInstaller({ release, repository }: Pick<PairingSteps, "release" | "repository">): Installer | undefined {
  return release.version === undefined || repository === undefined ? undefined : { version: release.version, repository }
}

/** Pairs with the machine, over SSH when the person uses it and otherwise
 *  from the link the machine shows. With no terminal, an SSH command that
 *  did not pair stops setup, because Enter at the link question would take
 *  another machine than the one SSH names. */
export async function pairMachine(client: SetupClient, given: SshCommand | undefined, deps: PairingSteps, requiredSsh = false): Promise<PairedMachine> {
  const installer = machineInstaller(deps)
  const ssh = given ?? (deps.interactive ? await askSshCommand(deps) : undefined)
  if (ssh !== undefined) {
    const runtimeId = await pairOverSsh(client, ssh, installer, deps)
    if (runtimeId !== undefined) return { runtimeId, ssh }
    if (!deps.interactive || requiredSsh) throw new Error("Setup could not pair with the machine over SSH.")
  }
  return { runtimeId: await pairFromLink(client, installer, deps) }
}

async function askSshCommand(deps: PairingSteps): Promise<SshCommand | undefined> {
  for (;;) {
    const answer = await deps.prompt(`SSH command you use to connect to the machine, for example ${SSH_EXAMPLE} (Enter: no SSH) `)
    if (answer === "") return undefined
    const command = parseSshCommand(answer)
    if (typeof command !== "string") return command
    deps.print(command)
  }
}

/** Unquoted characters with which the shell would do more than run one
 *  command with its words: a pipe, a list, a redirection, a subshell, a
 *  substitution, or a second line. */
const SHELL_OPERATORS = new Set(["|", "&", ";", "<", ">", "(", ")", "`", "\n"])
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/** The SSH command the person typed, split into words as their shell would
 *  split it, with the `NAME=value` words before `ssh` as SSH's environment
 *  and a leading `~` as their home folder. Answers the one line to show when
 *  the shell would run the line differently from that: an operator, a `$`
 *  variable, an open quote, or a command that is not `ssh`. */
function parseSshCommand(text: string, home = process.env.HOME ?? "~"): SshCommand | string {
  const operators = `Type the SSH command alone, without |, ;, &, <, > or other shell operators, for example ${SSH_EXAMPLE}.`
  const words: { text: string; assignment: boolean }[] = []
  let word: { text: string; assignment: boolean; quoted: boolean } | undefined
  let quote: "'" | "\"" | undefined
  const chars = [...text.trim()]
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index] ?? ""
    if (quote === "'") {
      if (char === "'") quote = undefined
      else word = { ...word ?? { text: "", assignment: false, quoted: true }, text: `${word?.text ?? ""}${char}` }
      continue
    }
    if (quote === "\"") {
      if (char === "$" || char === "`") return `Write each path in full or start it with ~, without $ variables, for example ${SSH_KEY_EXAMPLE}.`
      if (char === "\"") quote = undefined
      else {
        const next = chars[index + 1]
        const escaped = char === "\\" && (next === "\"" || next === "\\")
        if (escaped) index += 1
        word = { ...word ?? { text: "", assignment: false, quoted: true }, text: `${word?.text ?? ""}${escaped ? next : char}` }
      }
      continue
    }
    if (char === " " || char === "\t") {
      if (word !== undefined) words.push({ text: word.text, assignment: word.assignment })
      word = undefined
      continue
    }
    if (char === "$") return `Write each path in full or start it with ~, without $ variables, for example ${SSH_KEY_EXAMPLE}.`
    if (SHELL_OPERATORS.has(char) || (char === "#" && word === undefined)) return operators
    if (char === "'" || char === "\"") {
      quote = char
      word = { ...word ?? { text: "", assignment: false, quoted: false }, quoted: true }
      continue
    }
    if (char === "\\") {
      const next = chars[index + 1]
      if (next === undefined || next === "\n") return operators
      index += 1
      word = { text: `${word?.text ?? ""}${next}`, assignment: word?.assignment ?? false, quoted: true }
      continue
    }
    const atStart = word === undefined
    word ??= { text: "", assignment: false, quoted: false }
    if (atStart && char === "~" && (chars[index + 1] === undefined || chars[index + 1] === "/" || chars[index + 1] === " ")) {
      word.text = home
      continue
    }
    // The shell reads `NAME=value` as a variable only while the name is unquoted.
    if (char === "=" && !word.assignment && !word.quoted && VARIABLE_NAME.test(word.text) && words.every(({ assignment }) => assignment)) word.assignment = true
    word.text = `${word.text}${char}`
  }
  if (quote !== undefined) return `Close the quote in the SSH command, for example ${SSH_KEY_EXAMPLE}.`
  if (word !== undefined) words.push({ text: word.text, assignment: word.assignment })
  const leading = words.findIndex(({ assignment }) => !assignment)
  const first = leading === -1 ? words.length : leading
  const env = Object.fromEntries(words.slice(0, first).map(({ text: assignment }) => [assignment.slice(0, assignment.indexOf("=")), assignment.slice(assignment.indexOf("=") + 1)]))
  const command = words.slice(first).map(({ text: part }) => part)
  if (command[0] !== "ssh" || command.length < 2) return `Type one command that starts with ssh, for example ${SSH_EXAMPLE}.`
  return { words: command, env }
}

/** Answers each question SSH asks on this terminal, exactly as typed. With
 *  no terminal, the question ends the SSH run and stops setup. */
export function askForSsh(deps: PairingSteps): SshTerminal["ask"] {
  return async (question, secret, signal) => {
    if (!deps.interactive) throw new Error(`SSH asked "${question.trim()}", and setup has no terminal to ask it on. Run the SSH command once in a terminal to answer it, or give SSH what it asks for in its options, then run setup again.`)
    return await deps.prompt(question, { ...secret ? { secret: true, keyHint: false } as const : {}, trim: false, signal })
  }
}

/** Runs the person's SSH command with a command for the machine that
 *  installs this computer's release there when the machine needs it and
 *  opens a pairing window, and pairs from the link the window shows. Answers
 *  nothing, after it said why, when no pairing came of it. */
async function pairOverSsh(client: SetupClient, ssh: SshCommand, installer: Installer | undefined, deps: PairingSteps): Promise<string | undefined> {
  deps.print(installer === undefined ? "Connecting to the machine with SSH..." : `Connecting to the machine with SSH. It gets Flywheel ${installer.version} there if it does not have it yet.`)
  const shown = Promise.withResolvers<string>()
  let installerWarning: string | undefined
  let run: SshRun
  try {
    run = await deps.runSsh({ words: [...ssh.words, machineCommand(installer)], env: ssh.env }, {
      output: (line) => {
        const link = pairingLink(line)
        if (link !== undefined) shown.resolve(link)
      },
      say: (line) => {
        // The installer reports before setup can try passwordless sudo.
        // Show its warning only if setup has no newer answer.
        if (line.startsWith(LINGER_NOTICE_PREFIX)) installerWarning = line
        else if (line.startsWith(LINGER_RESULT)) {
          installerWarning = undefined
          deps.error(line)
        } else deps.print(line)
      },
      ask: askForSsh(deps),
    })
  } catch (cause) {
    deps.print(errorMessage(cause))
    return undefined
  }
  try {
    // A question of SSH that nobody answered rejects here and stops setup.
    const link = await Promise.race([shown.promise, run.exited.then(() => undefined)])
    if (link === undefined) {
      deps.print("The machine did not show a pairing link over SSH.")
      return undefined
    }
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await pairWith(client, link, deps)
      } catch (cause) {
        const last = attempt === PAIRING_ATTEMPTS
        deps.print(`Pairing failed: ${errorMessage(cause)}.${last ? "" : " Setup tries again."}`)
        if (last) return undefined
        await Bun.sleep(PAIRING_PAUSE_MS)
      }
    }
  } finally {
    await run.end()
    if (installerWarning !== undefined) deps.error(installerWarning)
  }
}

/** Shows what to run on the machine, and pairs from the link it shows there,
 *  or, on Enter, takes a machine this computer is already paired with. With
 *  no terminal, only the one machine this computer is paired with can be
 *  taken. */
async function pairFromLink(client: SetupClient, installer: Installer | undefined, deps: PairingSteps): Promise<string> {
  if (!deps.interactive) {
    await presenceSettled(client)
    const paired = client.snapshot().runtimes
    const [only] = paired
    if (only !== undefined && paired.length === 1) return only.runtimeId
    throw new Error(`This computer is paired with ${paired.length === 0 ? "no machine" : "several machines"}, so setup needs the SSH command you use to connect to the machine, for example flywheel remote machines setup ${SSH_EXAMPLE}.`)
  }
  if (installer === undefined) {
    deps.print("Install Flywheel on the machine, then run this command there:")
    deps.print("  flywheel remote pair")
  } else {
    deps.print("Run these two commands on the machine:")
    deps.print(`  curl -fsSL ${shellQuoted(bootstrapInstallerUrl("linux", installer.repository, installer.version))} | FLYWHEEL_VERSION=${shellQuoted(installer.version)} FLYWHEEL_REPO=${shellQuoted(installer.repository)} sh`)
    deps.print("  ~/.local/bin/flywheel remote pair")
  }
  await presenceSettled(client)
  for (;;) {
    const paired = client.snapshot().runtimes
    const enter = paired.length === 1 ? `use ${paired[0]?.label}` : paired.length > 1 ? "choose a paired machine" : "ask again"
    const answer = await deps.prompt(`Link that flywheel remote pair shows there, starting with https:// (Enter: ${enter}) `)
    if (answer === "") {
      if (paired.length === 0) continue
      return await chooseMachine(paired, deps)
    }
    try {
      return await pairWith(client, answer, deps)
    } catch (cause) {
      deps.print(errorMessage(cause) === "not a Flywheel pairing code" ? `${answer} is not a pairing link.` : `Pairing failed: ${errorMessage(cause)}`)
    }
  }
}

async function chooseMachine(paired: readonly RemoteRuntimeSummary[], deps: PairingSteps): Promise<string> {
  const [only] = paired
  if (only !== undefined && paired.length === 1) return only.runtimeId
  for (;;) {
    for (const [index, runtime] of paired.entries()) deps.print(`  ${index + 1}. ${runtime.label}`)
    const answer = await deps.prompt("Number of the machine, for example 1 (Enter: ask again) ")
    const chosen = /^\d+$/.test(answer) ? paired[Number(answer) - 1] : undefined
    if (chosen !== undefined) return chosen.runtimeId
  }
}

/** Pairs from `link`, and answers the id of the machine the pairing proved:
 *  the one that holds the private half of the link's key, whatever its name. */
async function pairWith(client: SetupClient, link: string, deps: PairingSteps): Promise<string> {
  const runtimeId = await pairingRuntimeId(parsePairingCodeUrl(link))
  await client.pair(link)
  const paired = client.snapshot().runtimes.find((runtime) => runtime.runtimeId === runtimeId)
  if (paired === undefined) throw new Error("The pairing did not add the machine to this computer.")
  deps.print(`Paired with ${paired.label}.`)
  return paired.runtimeId
}

/** The pairing link in one line of `flywheel remote pair` output, if the line is one. */
function pairingLink(line: string): string | undefined {
  const text = line.trim()
  if (!text.includes("#p=")) return undefined
  try {
    parsePairingCodeUrl(text)
    return text
  } catch {
    return undefined
  }
}

/** The command SSH runs on the machine, as one argument for the machine's
 *  login shell. With `installer`, a machine with no Flywheel, or with an
 *  earlier release than this computer's, first gets this computer's release
 *  from the public installer of that release. The installer's output goes
 *  to the error output, so the command's output is only the pairing window's. */
function machineCommand(installer: Installer | undefined): string {
  const lines = installer === undefined
    ? [
        `if [ ! -x "${MACHINE_FLYWHEEL}" ]; then echo "Flywheel is not installed on this machine, and the computer that runs setup has no release to install here." >&2; exit 1; fi`,
      ]
    : [
        `v=${shellQuoted(installer.version)}`,
        `build="$HOME/.flywheel/current/build.json"`,
        `have=""`,
        `if [ -f "$build" ]; then have=$(awk -F '"' '$2 == "version" { print $4; exit }' "$build"); fi`,
        `if [ ! -x "${MACHINE_FLYWHEEL}" ] || [ -z "$have" ] || awk -v a="$have" -v b="$v" 'BEGIN { split(a, x, "."); split(b, y, "."); for (i = 1; i <= 3; i++) if (x[i] + 0 != y[i] + 0) exit !(x[i] + 0 < y[i] + 0); exit 1 }'; then`,
        `  echo "Installing Flywheel $v on this machine..." >&2`,
        `  installer=$(curl -fsSL ${shellQuoted(bootstrapInstallerUrl("linux", installer.repository, installer.version))})`,
        `  printf '%s\\n' "$installer" | FLYWHEEL_VERSION="$v" FLYWHEEL_REPO=${shellQuoted(installer.repository)} sh >&2`,
        "fi",
      ]
  // Pairing ends this SSH session before the machine clones the repository.
  // Neither logind nor sudo can ask for a password here.
  lines.push(
    `if command -v loginctl >/dev/null && [ "$(loginctl show-user "$USER" -p Linger 2>/dev/null)" = Linger=no ]; then`,
    `  if loginctl enable-linger --no-ask-password "$USER" 2>/dev/null || sudo -n loginctl enable-linger "$USER" 2>/dev/null; then`,
    `    printf '%s\\n' "${LINGER_RESULT}turned on for $USER. Flywheel will keep running after you log out." >&2`,
    `  else`,
    `    printf ${shellQuoted(`${LINGER_RESULT}could not turn it on. ${lingerNotice("%s")}\\n`)} "$USER" "$USER" >&2`,
    `  fi`,
    `fi`,
  )
  return `sh -c ${shellQuoted(["set -e", ...lines, `exec "${MACHINE_FLYWHEEL}" remote pair`].join("\n"))}`
}
