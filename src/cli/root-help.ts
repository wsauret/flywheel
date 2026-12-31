// The root help as data. `flywheel --help` and the generated CLI reference
// (`bun run docs:generate`) both read it, so the two cannot disagree. It
// stays plain data on the startup path; only the module catalog loads lazily.

import { importComposing } from "./composition/module-registries.js"
import type { CliVerbSummary } from "../orchestration/module-contract/cli-contribution.js"
import type { FirstPartyModule } from "../orchestration/module-contract/module-catalog.js"
import { HEADLESS_FORMS } from "./headless-args.js"
import type { AccountDirectories } from "../infra/platform/files/directory-authorities.js"
import { accountModules, SUBCOMMANDS } from "./subcommands.js"

const ROOT_SYNOPSIS = [
  "flywheel [options]",
  "flywheel --session-id <id> [--project-root <dir>]",
  "flywheel <subcommand> [args]",
] as const

/** The summary paragraphs. The help wraps each one on lines of its own; the
 *  reference joins them. */
const ROOT_SUMMARY = [
  "Running flywheel with no arguments starts the interactive TUI. An explicit --project-root or FLYWHEEL_PROJECT_ROOT wins. Then the nearest directory wins, up to the Git root, that this machine knows as a project or that has a .flywheel directory. Otherwise, an interactive terminal chooses between the nearest Git root and starting directory before project services start, and later launches find that project again. Silent and headless invocations use the same precedence, then silently use the nearest Git root or current directory.",
  "The account home is a project only when --project-root or FLYWHEEL_PROJECT_ROOT names it. Started in the account home, the interactive TUI opens the project used last on this machine, and headless and web runs refuse. A terminal paired with another machine also offers that machine's projects when it asks.",
  "Account-global settings live in ~/.flywheel/flywheel.toml. Each project has one data folder for its sessions, memory, skills, and logs: its folder in ~/.flywheel/projects/, or the .flywheel folder of the project. The Project data setting says where, and /projects shows the place of each project.",
] as const

interface RootOptionForm {
  readonly syntax: string
  readonly note?: string
}

interface RootOption {
  readonly flags: string
  readonly description: string
  /** The invocations the option starts, which the help lists under it. */
  readonly forms?: readonly RootOptionForm[]
}

const ROOT_OPTIONS: readonly RootOption[] = [
  { flags: "-h, --help", description: "Show this help and exit." },
  { flags: "-v, --version", description: "Print the Flywheel version and exit." },
  { flags: "--project-root <dir>", description: "Folder of the project. Overrides FLYWHEEL_PROJECT_ROOT, the search for a known project, and interactive or silent fallback selection." },
  { flags: "--project-data <dir>", description: "Data folder of a headless run that hosts its own session (--task, --unattended, --disable-tool, or --auth-snapshot), or of a command that reads stored project data, such as 'flywheel events search' on exported evidence. The run keeps the project's sessions, memory, settings, and logs only there, and makes the folder when it is missing. Overrides FLYWHEEL_PROJECT_DATA." },
  { flags: "--remote", description: "Choose a project on a machine this terminal is paired with, and open it through the relay. Set up a machine with 'flywheel remote machines setup'." },
  { flags: "--session-id <id>, --session <id>", description: "Open an existing session as the first terminal tab. Use the full 12-digit hexadecimal ID from 'flywheel sessions list' or /status. In the terminal, press Ctrl+S, select a session, then press Ctrl+Y to copy its ID. Opening a session does not resume paused work. If the selected project has no matching session, Flywheel exits with status 1 without creating one. Not for --headless." },
  { flags: "--print-logs", description: "Mirror structured logs to stderr. While the TUI draws on the terminal, only a redirected stderr gets them." },
  {
    flags: "--headless",
    description: "Run without the TUI for CI/automation:",
    forms: HEADLESS_FORMS,
  },
  { flags: "--task <text>", description: "Run one direct headless task through the shared production runner." },
  { flags: "--deadline-seconds <n>", description: "Positive finite deadline in seconds for --task." },
  { flags: "--system-prompt <text>", description: "Replace the full direct-task system prompt. The override is recorded in session request-audit history and is not secret input." },
  { flags: "--model <id>", description: "Run a direct headless task on this model instead of the model of the Main agent role." },
  { flags: "--effort <level>", description: "Reasoning effort for --model." },
  { flags: "--disable-tool <name>", description: "Disable one active first-party tool for a headless session or direct task." },
  { flags: "--auth-profile <profile>", description: "Select the auth profile for a headless session or direct task." },
  { flags: "--acp", description: "Optional: a headless session always speaks Agent Client Protocol version 1 on standard input and output." },
  { flags: "--unattended", description: "Run one prompt in an unattended headless session. Omit publication and communication guidance. Omit ask_user and skills that need a person. Do not wait for a spent usage limit." },
  { flags: "--auth-snapshot <path>", description: "Consume a matching one-use auth snapshot from a trusted source." },
  { flags: "--jsonl", description: "With --task, write versioned JSONL progress and terminal records." },
  { flags: "--allow-persistent-processes", description: "Allow tools to start processes that survive this invocation." },
]

const ROOT_EXAMPLES = [
  "flywheel sessions list",
  "flywheel --session-id 0123456789ab",
  "flywheel sessions list --project-root ./my-project --json",
  "flywheel --project-root ./my-project --session-id 0123456789ab",
  "flywheel events search --errors --latest",
  "flywheel auth login --copilot",
] as const

interface CliNounSummary {
  readonly noun: string
  readonly verbs: readonly CliVerbSummary[]
}

interface RootHelp {
  readonly synopsis: readonly string[]
  readonly summary: readonly string[]
  /** The nouns the kernel table owns, in its order. */
  readonly kernel: readonly CliNounSummary[]
  /** The nouns the module catalog contributes. */
  readonly contributed: readonly CliNounSummary[]
  readonly options: readonly RootOption[]
  readonly examples: readonly string[]
}

/** The root help of a module catalog. A catalog other than the installed one
 *  is the reference generator's or a test's. With `enabledModuleIds`, a module
 *  that is off lists only the verbs that run while it is off (PI-CAP-001). */
export async function rootHelp(modules?: readonly FirstPartyModule[], enabledModuleIds?: readonly string[]): Promise<RootHelp> {
  const { installedCliNouns } = await importComposing(() => import("../orchestration/module-contract/module-catalog.js"))
  return {
    synopsis: ROOT_SYNOPSIS,
    summary: ROOT_SUMMARY,
    kernel: Object.entries(SUBCOMMANDS).map(([noun, { verbs }]) => ({ noun, verbs })),
    contributed: [...installedCliNouns(modules)].map(([noun, { module, verbs }]) => ({
      noun,
      verbs: Object.values(verbs).flatMap((verb) =>
        enabledModuleIds === undefined || enabledModuleIds.includes(module) || verb.runsWhileOff === true ? [verb, ...verb.forms ?? []] : []),
    })),
    options: ROOT_OPTIONS,
    examples: ROOT_EXAMPLES,
  }
}

/** `flywheel <noun> <verb syntax>`, without the program name. */
export function commandSyntax(noun: string, verb: CliVerbSummary): string {
  return verb.syntax === "" ? noun : `${noun} ${verb.syntax}`
}

const HELP_WIDTH = 80
const COMMAND_COLUMN = 28
const OPTION_COLUMN = 19

/** Greedy word wrap of `text` that starts at column `indent` and ends by the
 *  help width. The caller places the first line; every later line carries the
 *  indent. A bracketed group, such as an optional flag with its value, wraps
 *  as one word, and a word longer than the width keeps a line of its own. */
function wrap(text: string, indent: number): string {
  const lines = [""]
  for (const word of text.match(/\[[^\]]*\]\S*|\S+/g) ?? []) {
    const line = lines.at(-1) ?? ""
    if (line === "") lines[lines.length - 1] = word
    else if (indent + line.length + 1 + word.length > HELP_WIDTH) lines.push(word)
    else lines[lines.length - 1] = `${line} ${word}`
  }
  return lines.join(`\n${" ".repeat(indent)}`)
}

/** A help row: the description at `column`, wrapped to the help width. A
 *  label that reaches the column keeps the description on its line when the
 *  whole row fits, and otherwise the description takes a line of its own. */
function row(label: string, description: string, column: number): string {
  if (label.length < column) return `${label.padEnd(column)}${wrap(description, column)}`
  if (label.length + 2 + description.length <= HELP_WIDTH) return `${label}  ${description}`
  return `${label}\n${" ".repeat(column)}${wrap(description, column)}`
}

/** An option row, then each invocation it starts on lines of its own; an
 *  invocation that does not fit continues further indented. */
function optionRow({ flags, description, forms = [] }: RootOption): string[] {
  return [
    row(`  ${flags}`, description, OPTION_COLUMN),
    ...forms.map(({ syntax, note }) => `${" ".repeat(OPTION_COLUMN)}${wrap(note === undefined ? syntax : `${syntax} (${note})`, OPTION_COLUMN + 2)}`),
  ]
}

/** The root help for the module selection of `account`, or of the whole
 *  catalog. Kernel and module subcommands share one row layout. */
export async function rootUsage(account?: Pick<AccountDirectories, "userDataRoot">): Promise<string> {
  const enabledModuleIds = account && (await accountModules(account)).composition.enabledModuleIds
  const { synopsis: [first, ...more], summary, kernel, contributed, options, examples } = await rootHelp(undefined, enabledModuleIds)
  return [
    `Usage: ${first}`,
    ...more.map((line) => `       ${line}`),
    "",
    ...summary.map((paragraph) => wrap(paragraph, 0)),
    "",
    "Subcommands:",
    ...[...kernel, ...contributed].flatMap(({ noun, verbs }) => verbs.map((verb) => row(`  ${commandSyntax(noun, verb)}`, verb.description, COMMAND_COLUMN))),
    "",
    "Options:",
    ...options.flatMap(optionRow),
    "",
    "Examples:",
    ...examples.map((example) => `  ${example}`),
    "",
    "Run 'flywheel <subcommand> --help' for subcommand details.",
  ].join("\n")
}
