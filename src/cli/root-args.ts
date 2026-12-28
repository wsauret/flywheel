import { isSessionId } from "../infra/substrate/session-id.js"
import { isSubcommand } from "./subcommands.js"

export type RootCliAction =
  | {
    readonly kind: "run"
    readonly args: readonly string[]
    readonly projectRootOption?: string
    /** The folder that `--project-data` names, as it was given (`named-project-data.ts`). */
    readonly projectDataOption?: string
    readonly sessionId?: string
    readonly allowPersistentProcesses?: true
    /** The terminal opens a project on a paired machine through the relay
     *  (PI-REMOTE-016) instead of a project on this machine. */
    readonly remote?: true
  }
  | { readonly kind: "help" }
  | { readonly kind: "version" }
  | { readonly kind: "error"; readonly message: string }

const PROJECT_ROOT_FLAG = "--project-root"
const PROJECT_DATA_FLAG = "--project-data"
const VALUE_ROOT_FLAGS = [PROJECT_ROOT_FLAG, PROJECT_DATA_FLAG] as const
const ALLOW_PERSISTENT_PROCESSES_FLAG = "--allow-persistent-processes"
const REMOTE_FLAG = "--remote"
const BOOLEAN_LAUNCH_FLAGS = new Set(["--print-logs", "--headless", "--jsonl", "--acp", "--unattended"])
const VALUE_LAUNCH_FLAGS = new Set(["--task", "--system-prompt", "--model", "--effort", "--deadline-seconds", "--disable-tool", "--auth-profile", "--auth-snapshot"])
const HELP_FLAGS = new Set(["--help", "-h"])
const VERSION_FLAGS = new Set(["--version", "-v"])

/** Classify the root argument vector. Invocation-only root options are startup
 * input rather than subcommand arguments, so they are extracted here and the
 * surviving arguments are what the subcommand router and launch modes see.
 * A literal `--` ends option parsing: everything after it belongs to the
 * subcommand. Only a bare first word asks the subcommand table, so a launch
 * with no subcommand never loads the module catalog here. */
export async function rootCliAction(args: readonly string[]): Promise<RootCliAction> {
  const extracted = extractRootLaunchOptions(args)
  if (!extracted.ok) return { kind: "error", message: extracted.message }
  const rest = extracted.rest
  const run: RootCliAction = {
    kind: "run",
    args: rest,
    ...(extracted.projectRoot === undefined ? {} : { projectRootOption: extracted.projectRoot }),
    ...(extracted.projectData === undefined ? {} : { projectDataOption: extracted.projectData }),
    ...(extracted.allowPersistentProcesses ? { allowPersistentProcesses: true as const } : {}),
    ...(extracted.remote ? { remote: true as const } : {}),
  }

  const first = rest[0]
  if (extracted.remote) {
    if (extracted.projectRoot !== undefined) return { kind: "error", message: `${REMOTE_FLAG} opens a project on another machine; it is not valid with ${PROJECT_ROOT_FLAG}` }
    if (first !== undefined && !first.startsWith("-")) return { kind: "error", message: `${REMOTE_FLAG} opens the terminal; it is not valid with a subcommand` }
    if (rest.includes("--headless")) return { kind: "error", message: `${REMOTE_FLAG} opens the terminal; it is not valid with --headless` }
  }
  if (rest.length === 0) return run
  if (first && await isSubcommand(first)) return run
  if (first && !first.startsWith("-")) return { kind: "error", message: `Unknown subcommand or argument: ${first}` }
  if (rest.some((arg) => VERSION_FLAGS.has(arg))) return { kind: "version" }
  if (rest.some((arg) => HELP_FLAGS.has(arg))) return { kind: "help" }
  const isHeadlessLaunch = rest.includes("--headless")
  const hasDirectTask = rest.some((arg) => arg === "--task" || arg.startsWith("--task="))
  const hasDeadline = rest.some((arg) => arg === "--deadline-seconds" || arg.startsWith("--deadline-seconds="))
  if (hasDeadline && !isHeadlessLaunch) return { kind: "error", message: "Unknown option: --deadline-seconds" }
  if (rest.includes("--jsonl") && (!isHeadlessLaunch || !hasDirectTask)) return { kind: "error", message: "--jsonl is only valid with --headless --task" }
  const hasSystemPrompt = rest.some((arg) => arg === "--system-prompt" || arg.startsWith("--system-prompt="))
  if (rest.includes("--acp") && (!isHeadlessLaunch || hasDirectTask)) return { kind: "error", message: "--acp is only valid with a headless session" }
  if (rest.includes("--unattended") && (!isHeadlessLaunch || hasDirectTask)) return { kind: "error", message: "--unattended is only valid with a headless session" }
  if (isHeadlessLaunch && !hasDirectTask && hasDeadline) return { kind: "error", message: "--deadline-seconds is only valid with --task; session settings use protocol mutations" }
  if (hasSystemPrompt && (!isHeadlessLaunch || !hasDirectTask)) return { kind: "error", message: "--system-prompt is only valid with --headless --task" }
  const hasModel = rest.some((arg) => arg === "--model" || arg.startsWith("--model="))
  if (hasModel && (!isHeadlessLaunch || !hasDirectTask)) return { kind: "error", message: "--model is only valid with --headless --task" }
  const hasEffort = rest.some((arg) => arg === "--effort" || arg.startsWith("--effort="))
  if (hasEffort && !hasModel) return { kind: "error", message: "--effort is only valid with --model" }

  return parseLaunchFlags(run, isHeadlessLaunch)
}

/** Only a terminal launch consumes --session here. Subcommands such as
 *  events search already took their own arguments, including --session. */
function parseLaunchFlags(run: Extract<RootCliAction, { kind: "run" }>, isHeadlessLaunch: boolean): RootCliAction {
  const rest = run.args
  let withSession: RootCliAction | undefined
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]
    if (!arg) continue
    if (BOOLEAN_LAUNCH_FLAGS.has(arg)) continue
    const equals = arg.indexOf("=")
    const flag = equals < 0 ? arg : arg.slice(0, equals)
    if (!isHeadlessLaunch && (flag === "--session-id" || flag === "--session")) {
      if (withSession !== undefined) return { kind: "error", message: "Give only one session ID with --session-id or --session" }
      const start = index
      const given = equals < 0 ? rest[++index] : arg.slice(equals + 1)
      const sessionId = given?.trim().toLowerCase()
      if (!sessionId || sessionId.startsWith("--")) return { kind: "error", message: `${flag} requires a value` }
      if (!isSessionId(sessionId)) return { kind: "error", message: `${flag} requires a full 12-digit hexadecimal session ID` }
      withSession = { ...run, sessionId, args: rest.toSpliced(start, index - start + 1) }
      continue
    }
    if (equals > 0 && VALUE_LAUNCH_FLAGS.has(flag)) {
      if (!isHeadlessLaunch) return { kind: "error", message: `Unknown option: ${flag}` }
      if (arg.length === flag.length + 1) return { kind: "error", message: `${flag} requires a value` }
      continue
    }
    if (VALUE_LAUNCH_FLAGS.has(arg)) {
      const result = validateLaunchValueFlag(rest, index, isHeadlessLaunch)
      if (result.action) return result.action
      index = result.nextIndex
      continue
    }
    if (arg.startsWith("-")) return { kind: "error", message: `Unknown option: ${arg}` }
    return { kind: "error", message: `Unknown subcommand or argument: ${arg}` }
  }

  return withSession ?? run
}

type RootLaunchOptionsExtraction =
  | {
    readonly ok: true
    readonly projectRoot: string | undefined
    readonly projectData: string | undefined
    readonly allowPersistentProcesses: boolean
    readonly remote: boolean
    readonly rest: readonly string[]
  }
  | { readonly ok: false; readonly message: string }

/** Splits the invocation-only root options from the arguments the command
 *  reads. It reads no subcommand table. */
function extractRootLaunchOptions(args: readonly string[]): RootLaunchOptionsExtraction {
  const rest: string[] = []
  const values = new Map<typeof VALUE_ROOT_FLAGS[number], string>()
  let allowPersistentProcesses = false
  let remote = false
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === undefined) continue
    if (arg === "--") {
      rest.push(...args.slice(index))
      break
    }
    if (arg === ALLOW_PERSISTENT_PROCESSES_FLAG) {
      allowPersistentProcesses = true
      continue
    }
    if (arg === REMOTE_FLAG) {
      remote = true
      continue
    }
    const flag = VALUE_ROOT_FLAGS.find((candidate) => arg === candidate || arg.startsWith(`${candidate}=`))
    if (flag === undefined) {
      rest.push(arg)
      continue
    }
    if (values.has(flag)) return { ok: false, message: `${flag} may be given once` }
    const given = arg === flag ? args[++index] : arg.slice(flag.length + 1)
    if (!given || given.startsWith("--")) return { ok: false, message: `${flag} requires a value` }
    values.set(flag, given)
  }
  return { ok: true, projectRoot: values.get(PROJECT_ROOT_FLAG), projectData: values.get(PROJECT_DATA_FLAG), allowPersistentProcesses, remote, rest }
}

interface LaunchValueValidation {
  readonly nextIndex: number
  readonly action?: RootCliAction
}

function validateLaunchValueFlag(
  args: readonly string[],
  index: number,
  isHeadlessLaunch: boolean,
): LaunchValueValidation {
  const arg = args[index]
  if (!arg) return { nextIndex: index }
  if (!isHeadlessLaunch) return { nextIndex: index, action: { kind: "error", message: `Unknown option: ${arg}` } }
  const nextIndex = index + 1
  const value = args[nextIndex]
  if (!value || value.startsWith("--")) {
    return { nextIndex, action: { kind: "error", message: `${arg} requires a value` } }
  }
  return { nextIndex }
}
