import { canonicalize } from "../infra/providers/canonical-name.js"
import { REASONING_EFFORTS } from "../infra/providers/llm/models/reasoning-effort.js"
import { canonicalModelId } from "../infra/providers/model-id.js"
import { isOneOf } from "../infra/guards/is-one-of.js"

const AUTH_FLAGS = "[--auth-profile <profile>] [--auth-snapshot <absolute-path>]"

/** The headless invocations. The headless usage and the root help both list them, so the two cannot disagree. */
export const HEADLESS_FORMS: readonly { readonly syntax: string; readonly note: string }[] = [
  { syntax: `flywheel --headless [--acp] [--unattended] [--disable-tool <name>]... ${AUTH_FLAGS}`, note: "Session over Agent Client Protocol v1" },
  { syntax: `flywheel --headless --task <text> [--system-prompt <text>] [--model <id|tier>] [--effort <level>] [--disable-tool <name>]... ${AUTH_FLAGS} [--deadline-seconds <seconds>] [--jsonl]`, note: "Direct Task" },
]

export const HEADLESS_USAGE =
  HEADLESS_FORMS.map(({ syntax }, index) => `${index === 0 ? "Usage: " : "       "}${syntax}\n`).join("") + "\n" +
  "  --headless       Run without TUI (CI/automation). Without --task, speak Agent Client Protocol version 1 on stdin and stdout. The session runs in the account service, as a terminal's session does, and keeps running when this process ends. With --unattended, --disable-tool, or --auth-snapshot, this process runs the session itself and holds the project alone.\n" +
  "  --acp            Optional: a headless session always speaks Agent Client Protocol version 1.\n" +
  "  --unattended     Run one prompt in an unattended headless session. Omit publication and communication guidance. Omit ask_user and skills that need a person. Do not wait for a spent usage limit.\n" +
  "  --task           Run one direct task through the shared production runner.\n" +
  "  --system-prompt  Replace the complete system prompt for a direct headless task; recorded in request-audit history, not secret input.\n" +
  "  --model          Use a model ID or an enabled-model tier (cheap, mid, powerful) instead of the model of the Main agent role.\n" +
  "  --effort         Reasoning effort for --model (defaults to the effort of the Main agent role).\n" +
  "  --auth-profile   Profile ID or unique display name.\n" +
  "  --project-data   Folder for the project's sessions, memory, settings, and logs of this run, instead of the project's own data folder. Only for a run that hosts its own session. Overrides FLYWHEEL_PROJECT_DATA.\n" +
  "  --auth-snapshot  Absolute path to a matching one-use snapshot from a trusted source.\n" +
  "  --disable-tool   Disable one active first-party tool for this invocation. Repeatable.\n" +
  "  --deadline-seconds\n" +
  "                   Positive finite deadline for --task.\n" +
  "  --jsonl          With --task, write the versioned JSONL contract to stdout.\n" +
  "  --allow-persistent-processes\n" +
  "                   Allow tools to start processes that survive this invocation.\n"

export function hasHeadlessFlag(argv: readonly string[]): boolean {
  return argv.includes("--headless")
}

export function headlessTask(argv: readonly string[]): string | undefined {
  const task = readFlagArg(argv, "--task")
  return task && task.length > 0 ? task : undefined
}

export function headlessSystemPrompt(argv: readonly string[]): string | undefined {
  const values = readFlagArgs(argv, "--system-prompt")
  if (values.length === 0) return undefined
  if (!hasHeadlessFlag(argv) || !headlessTask(argv)) throw new Error("--system-prompt is only valid with --headless --task")
  if (values.some((value) => value.length === 0)) throw new Error("--system-prompt requires a non-empty value")
  if (values.length > 1) throw new Error("--system-prompt must not be repeated")
  return values[0]
}

/** Model override for a direct headless task. A tier resolves against the
 *  captured profile's enabled catalog; a concrete ID remains fixed. */
export function headlessModel(argv: readonly string[]): string | undefined {
  const value = readFlagArg(argv, "--model")
  if (value === undefined) return undefined
  if (!hasHeadlessFlag(argv) || !headlessTask(argv)) throw new Error("--model is only valid with --headless --task")
  if (value.length === 0) throw new Error("--model requires a non-empty value")
  return canonicalModelId(value)
}

/** Reasoning effort for the `--model` of a direct headless task, in its canonical spelling. An effort that no request
 *  can state is refused, because the run would drop it and still report it. */
export function headlessEffort(argv: readonly string[]): string | undefined {
  const value = readFlagArg(argv, "--effort")
  if (value === undefined) return undefined
  if (headlessModel(argv) === undefined) throw new Error("--effort is only valid with --model")
  if (value.length === 0) throw new Error("--effort requires a non-empty value")
  const effort = canonicalize(value)
  if (!isOneOf(REASONING_EFFORTS, effort)) throw new Error(`--effort must be one of ${REASONING_EFFORTS.join(", ")}`)
  return effort
}

export function headlessAuthProfile(argv: readonly string[]): string | undefined {
  const value = readFlagArg(argv, "--auth-profile")
  return value && value.length > 0 ? value : undefined
}

export function headlessAuthSnapshot(argv: readonly string[]): string | undefined {
  const value = readFlagArg(argv, "--auth-snapshot")
  return value && value.length > 0 ? value : undefined
}

export function headlessDeadlineSeconds(argv: readonly string[]): number | undefined {
  const value = readFlagArg(argv, "--deadline-seconds")
  if (value === undefined) return undefined
  if (!hasHeadlessFlag(argv)) throw new Error("--deadline-seconds is only valid with --headless")
  const seconds = Number(value)
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("--deadline-seconds requires a positive finite number")
  return seconds
}

export function headlessDisabledTools(argv: readonly string[]): readonly string[] {
  const values: string[] = []
  const flag = "--disable-tool"
  const prefix = `${flag}=`
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === flag) {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith("--") || value.length === 0) throw new Error("--disable-tool requires a non-empty canonical tool name")
      values.push(value)
      index += 1
    } else if (arg?.startsWith(prefix)) {
      const value = arg.slice(prefix.length)
      if (value.length === 0) throw new Error("--disable-tool requires a non-empty canonical tool name")
      values.push(value)
    }
  }
  if (values.length > 0 && !hasHeadlessFlag(argv)) throw new Error("--disable-tool is only valid with --headless")
  if (new Set(values).size !== values.length) throw new Error("--disable-tool names must not contain duplicates")
  return values
}

/** Whether a headless session is a client of the resident account service, as
 *  a terminal is (ARCH-RUNTIME-004): a chat that a person reads, with
 *  the account's own tools and credentials. A chat that no person reads, or
 *  one that disables tools or brings its own credentials, hosts its own
 *  runtime and never looks for or starts a service. */
export function headlessChatAttaches(argv: readonly string[]): boolean {
  const given = (flag: string) => argv.some((arg) => arg === flag || arg.startsWith(`${flag}=`))
  return isHeadlessChat(argv) && !given("--unattended") && !given("--disable-tool") && !given("--auth-snapshot")
}

export function needsHeadlessUsage(argv: readonly string[]): boolean {
  return hasHeadlessFlag(argv) && !isHeadlessChat(argv) && !headlessTask(argv)
}

/** Headless runs an Agent Client Protocol chat unless it selects a direct task. */
export function isHeadlessChat(argv: readonly string[]): boolean {
  return hasHeadlessFlag(argv) && !argv.some((arg) => arg === "--task" || arg.startsWith("--task="))
}

function readFlagArg(argv: readonly string[], flag: string) {
  const prefix = `${flag}=`
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === flag) {
      const value = argv[index + 1]
      return value?.startsWith("--") ? undefined : value
    }
    if (arg?.startsWith(prefix)) return arg.slice(prefix.length)
  }
}

function readFlagArgs(argv: readonly string[], flag: string): string[] {
  const values: string[] = []
  const prefix = `${flag}=`
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === flag) {
      const value = argv[index + 1]
      values.push(value === undefined || value.startsWith("--") ? "" : value)
      index += 1
    } else if (arg?.startsWith(prefix)) {
      values.push(arg.slice(prefix.length))
    }
  }
  return values
}
