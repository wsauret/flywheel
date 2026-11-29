import { GATE_HOOK_TIMEOUT_SECONDS } from "../../../../infra/providers/antigravity-gate-hook.js"
import { executableRoleCommand } from "../../../../infra/platform/cli-subprocess.js"
import { EXECUTABLE_ROLES } from "../../../../infra/platform/executable-roles.js"

/** One handler of a `hooks.json` event, in the engine's documented form: a
 *  single shell command string and a timeout in seconds. */
export interface GateHookHandler {
  readonly type: "command"
  readonly command: string
  readonly timeout: number
}

/** The engine environment variable that holds the gate hook command of the
 *  Flywheel process that started the engine (ARCH-PROVIDERS-091). */
export const GATE_HOOK_VARIABLE = "FLYWHEEL_AGY_GATE_HOOK"

/** The PreInvocation handler that every login's `hooks.json` holds on
 *  `platform`. Its bytes depend on no process: the engine runs hooks with its
 *  own environment, through `sh` on POSIX and `cmd /s /c` on Windows (agy
 *  1.5.14, observed on macOS, Linux, and Windows), so the command runs the
 *  value of `GATE_HOOK_VARIABLE` that the launch of each engine sets. Several
 *  Flywheel processes can then serve one login, and each engine's step hook
 *  asks the gate of the process that started it. An engine that runs without
 *  the variable runs no gate hook client, so no gate sees its primer and the
 *  bridge fails the session before any of its content (ARCH-PROVIDERS-087). */
export function loginGateHookHandler(platform: NodeJS.Platform): GateHookHandler {
  const command = platform === "win32" ? `%${GATE_HOOK_VARIABLE}%` : `eval "$${GATE_HOOK_VARIABLE}"`
  return { type: "command", command, timeout: GATE_HOOK_TIMEOUT_SECONDS }
}

/** The command that runs this executable's gate hook client
 *  (ARCH-PROVIDERS-087) against the step gate at `address` for one login, the
 *  value of `GATE_HOOK_VARIABLE` for an engine of this process. `entry` is the
 *  argv that starts the client role, by default the running executable's own
 *  form for an installed or a source run. The command is quoted for the shell
 *  the engine runs hooks in on `platform`. Throws when the Windows form would
 *  hold text that `cmd.exe` changes or cannot carry. */
export function gateHookCommand(options: {
  readonly address: string
  readonly loginGateId: string
  readonly entry?: readonly string[]
  readonly platform?: NodeJS.Platform
}): string {
  const argv = [...options.entry ?? executableRoleCommand(EXECUTABLE_ROLES.antigravityGate), options.address, options.loginGateId]
  return (options.platform ?? process.platform) === "win32" ? windowsCommand(argv) : argv.map(posixWord).join(" ")
}

const POSIX_PLAIN = /^[\w@%+=:,./-]+$/

/** One `sh` word: plain when it has no shell syntax, otherwise single-quoted,
 *  where only a single quote needs an escape. */
function posixWord(argument: string): string {
  return POSIX_PLAIN.test(argument) ? argument : `'${argument.replaceAll("'", `'\\''`)}'`
}

const WINDOWS_PLAIN = /^[^\s&|<>()^]+$/
// The engine runs a hook as `cmd /s /c "<command>"`, which removes only the
// outer quote pair, so every quote inside the command keeps its meaning. A
// quoted word cannot carry a double quote or a line break.
const WINDOWS_UNQUOTABLE = /["\r\n]/
// `cmd` expands `%NAME%` inside quotes, and `!NAME!` when the registry turns
// on delayed expansion; a lone `%` or `!` stays literal. Expansion reads the
// whole line, so a `%` of one word can pair with a `%` of the next.
const WINDOWS_EXPANSION = /%[^%]+%|![^!]+!/

/** The words for `cmd.exe`, each plain when it needs no quotes, otherwise
 *  quoted. Backslashes that end a quoted word are doubled so they do not
 *  escape its closing quote. */
function windowsCommand(argv: readonly string[]): string {
  const unquotable = argv.find((argument) => WINDOWS_UNQUOTABLE.test(argument))
  if (unquotable !== undefined) throw new Error(`a Windows hook command cannot carry the argument ${JSON.stringify(unquotable)}`)
  const command = argv.map((argument) => (WINDOWS_PLAIN.test(argument) ? argument : `"${argument.replace(/\\+$/, "$&$&")}"`)).join(" ")
  const expansion = WINDOWS_EXPANSION.exec(command)
  if (expansion) throw new Error(`a Windows hook command cannot carry ${JSON.stringify(expansion[0])}, which cmd.exe expands`)
  return command
}
