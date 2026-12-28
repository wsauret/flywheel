import { CliArgsError, type CliArgsResult, parseArgsResult, parseTimeInput, requiredValue } from "../../infra/parsing/cli-args.js"

export interface CliOptions {
  pattern?: string
  sessionId?: string
  requestId?: string
  typePatterns: string[]
  actor?: string
  errorsOnly: boolean
  caseSensitive: boolean
  regex: boolean
  json: boolean
  listTypes: boolean
  gaps: boolean
  count: boolean
  countField?: "type" | "actor"
  help: boolean
  limit: number
  order: "asc" | "desc"
  afterPosition: number
  sinceTimestamp?: number
  untilTimestamp?: number
  showGapColumn: boolean
  aroundPosition?: number
  aroundRadius: number
  reconstructRequestId?: string
  timeoutSeconds: number
}

/** No search may hold a caller longer than this; agents run it unattended. */
export const MAX_TIMEOUT_SECONDS = 60

export function parseArgs(args: string[]): CliArgsResult<CliOptions> {
  return parseArgsResult(() => parseArgsOrThrow(args))
}

function parseArgsOrThrow(args: string[]): CliOptions {
  const options: CliOptions = {
    typePatterns: [],
    errorsOnly: false,
    caseSensitive: false,
    regex: false,
    json: false,
    listTypes: false,
    gaps: false,
    count: false,
    showGapColumn: false,
    help: false,
    limit: 80,
    order: "asc",
    afterPosition: 0,
    aroundRadius: 20,
    timeoutSeconds: 30,
  }
  const patternParts: string[] = []
  /** Canonical option name to the spelling the person typed first. */
  const given = new Map<string, string>()
  let positional = false

  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (!arg) continue

    if (positional) {
      patternParts.push(arg)
      continue
    }

    const option = OPTION_ALIASES.get(arg) ?? arg
    if (arg.startsWith("-") && arg !== "--" && !given.has(option)) given.set(option, arg)
    switch (arg) {
      case "--":
        positional = true
        break
      case "--help":
      case "-h":
        options.help = true
        break
      case "--session":
      case "-s":
        options.sessionId = requiredValue(args, ++index, arg)
        break
      case "--type":
      case "-t":
        options.typePatterns.push(requiredValue(args, ++index, arg))
        break
      case "--actor":
        options.actor = requiredValue(args, ++index, arg)
        break
      case "--errors":
        options.errorsOnly = true
        break
      case "--regex":
        options.regex = true
        break
      case "--case-sensitive":
        options.caseSensitive = true
        break
      case "--json":
        options.json = true
        break
      case "--list-types":
        options.listTypes = true
        break
      case "--gaps":
        options.gaps = true
        break
      case "--request":
        options.requestId = requiredValue(args, ++index, arg)
        break
      case "--since":
        options.sinceTimestamp = parseTimeInput(requiredValue(args, ++index, arg), arg)
        break
      case "--until":
        options.untilTimestamp = parseTimeInput(requiredValue(args, ++index, arg), arg)
        break
      case "--show-gaps":
        options.showGapColumn = true
        break
      case "--count":
        options.count = true
        options.countField = parseOptionalCountField(args, index + 1)
        if (options.countField) index++
        break
      case "--latest":
        options.order = "desc"
        break
      case "--limit":
      case "-n":
        options.limit = parseNonNegativeInt(requiredValue(args, ++index, arg), arg)
        break
      case "--after":
        options.afterPosition = parseNonNegativeInt(requiredValue(args, ++index, arg), arg)
        break
      case "--around":
        options.aroundPosition = parseNonNegativeInt(requiredValue(args, ++index, arg), arg)
        break
      case "--context":
      case "-C":
        options.aroundRadius = parseNonNegativeInt(requiredValue(args, ++index, arg), arg)
        break
      case "--reconstruct":
        options.reconstructRequestId = requiredValue(args, ++index, arg)
        break
      case "--timeout":
        options.timeoutSeconds = parseNonNegativeInt(requiredValue(args, ++index, arg), arg)
        if (options.timeoutSeconds < 1 || options.timeoutSeconds > MAX_TIMEOUT_SECONDS) {
          throw new CliArgsError(`--timeout must be between 1 and ${MAX_TIMEOUT_SECONDS} seconds`)
        }
        break
      default:
        if (arg.startsWith("-")) throw new CliArgsError(`Unknown option: ${arg}`)
        patternParts.push(arg)
    }
  }

  if (patternParts.length > 0) options.pattern = patternParts.join(" ")
  if (!options.help) refuseIgnoredOptions(given, options.pattern !== undefined)
  return options
}

const OPTION_ALIASES = new Map([["-h", "--help"], ["-s", "--session"], ["-t", "--type"], ["-n", "--limit"], ["-C", "--context"]])

const PATTERN = "a pattern"

/** The options each mode reads, spelled as the help spells them. A mode refuses
 *  every other option, so output that an option did not shape never looks as if
 *  it did. A plain search reads every option that selects no mode. */
const MODE_OPTIONS = {
  "--list-types": ["--session", "--type", "--actor", "--since", "--until", "--after", "--around", "-C", "--json", "--timeout"],
  "--gaps": ["--session", "--request", "--since", "--until", "--json", "--timeout"],
  "--count": [
    PATTERN, "--session", "--type", "--actor", "--errors", "--regex", "--case-sensitive", "--request", "--since", "--until",
    "--after", "--around", "-C", "--json", "--timeout",
  ],
  "--reconstruct": ["--session", "--json", "--timeout"],
} as const

type Mode = keyof typeof MODE_OPTIONS

function selectedMode(options: CliOptions): Mode | undefined {
  if (options.listTypes) return "--list-types"
  if (options.gaps) return "--gaps"
  if (options.count) return "--count"
  if (options.reconstructRequestId !== undefined) return "--reconstruct"
  return undefined
}

/** What the hard-exit clock prints when a search runs past --timeout. It
 *  suggests only the narrowing filters that the person did not give and that
 *  the selected mode takes, and a longer timeout only while one is allowed. */
export function timeoutMessage(options: CliOptions): string {
  const mode = selectedMode(options)
  const accepted: readonly string[] | undefined = mode === undefined ? undefined : MODE_OPTIONS[mode]
  const takes = (option: string) => accepted === undefined || accepted.includes(option)
  const since = takes("--since") && options.sinceTimestamp === undefined
  const until = takes("--until") && options.untilTimestamp === undefined
  const narrowing = [
    takes("--session") && options.sessionId === undefined ? "--session" : null,
    takes("--type") && options.typePatterns.length === 0 ? "--type" : null,
    since && until ? "--since/--until" : since ? "--since" : until ? "--until" : null,
    takes("--after") && options.afterPosition === 0 && options.aroundPosition === undefined ? "--after/--around" : null,
  ].filter((option) => option !== null)
  const raise = options.timeoutSeconds < MAX_TIMEOUT_SECONDS
  const advice = narrowing.length > 0
    ? ` Narrow it with ${orList(narrowing)}${raise ? ", or raise --timeout" : ""}.`
    : raise ? " Raise --timeout." : ""
  return `events search timed out after ${options.timeoutSeconds}s.${advice}\n`
}

function refuseIgnoredOptions(given: ReadonlyMap<string, string>, hasPattern: boolean): void {
  const modes = [...given.keys()].filter((option): option is Mode => option in MODE_OPTIONS)
  if (modes.length > 1) throw new CliArgsError(`${andList(modes.map((mode) => given.get(mode) ?? mode))} cannot be combined; give one mode.`)
  if (given.has("--around") && given.has("--after")) {
    throw new CliArgsError(`${given.get("--around")} and ${given.get("--after")} cannot be combined.`)
  }
  const mode = modes[0]
  if (!mode) return
  const accepted: readonly string[] = MODE_OPTIONS[mode]
  const ignored = [
    ...(hasPattern && !accepted.includes(PATTERN) ? [PATTERN] : []),
    ...[...given].filter(([option]) => option !== mode && option !== "--help" && !accepted.includes(helpSpelling(option)))
      .map(([, typed]) => typed),
  ]
  if (ignored.length > 0) {
    throw new CliArgsError(`${mode} does not take ${orList(ignored)}; ${mode} takes only ${andList(MODE_OPTIONS[mode])}.`)
  }
}

function helpSpelling(option: string): string {
  return option === "--context" ? "-C" : option
}

function orList(items: readonly string[]): string {
  return joinList(items, "or")
}

function andList(items: readonly string[]): string {
  return joinList(items, "and")
}

function joinList(items: readonly string[], conjunction: "and" | "or"): string {
  if (items.length <= 2) return items.join(` ${conjunction} `)
  return `${items.slice(0, -1).join(", ")}, ${conjunction} ${items.at(-1)}`
}

/** The help line under a mode option. */
function modeHelp(mode: Mode): string {
  return `                            Takes only ${andList(MODE_OPTIONS[mode])}.`
}

function parseNonNegativeInt(value: string, flag: string): number {
  const parsed = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed)) throw new CliArgsError(`${flag} requires a non-negative integer`)
  return parsed
}

function parseOptionalCountField(args: string[], index: number): "type" | "actor" | undefined {
  const value = args[index]
  if (value === "type" || value === "actor") return value
  return undefined
}

export function eventSearchUsage(): string {
  return [
    "Usage:",
    "  flywheel events search [options] [pattern]",
    "",
    "Searches one merged, timestamp-ordered timeline from two sources: durable",
    "facts in flywheel.sqlite (tagged store) and diagnostics records in log/*.jsonl",
    "(tagged log, including Log output as log.<level>). Both are in the project's data",
    "folder: its folder in ~/.flywheel/projects/, or .flywheel in the project.",
    "",
    "--list-types, --gaps, --count, and --reconstruct each select a mode; give at most one.",
    "",
    "Options:",
    "  -s, --session <id>         Restrict to one session id.",
    "  -t, --type <pattern>       Restrict event types in both sources. Repeatable. Supports * glob or substring.",
    "      --actor <actor>        Restrict actor.",
    "      --project-root <dir>   Project whose store and log are searched. Default: the current project.",
    "      --project-data <dir>   Data folder to search instead of the project's own, such as that of a headless run.",
    "      --errors              Show failure-shaped events plus log.error/log.warn records.",
    "      --regex               Treat pattern as a JavaScript regular expression.",
    "      --case-sensitive      Disable default case-insensitive matching.",
    "      --latest              Show newest matches first.",
    "      --after <position>    Start after a store position; log records after the timestamp of the",
    "                            last store row at or before it.",
    "      --around <position>   Search near a store position; log records inside the window's time span.",
    "                            Not with --after.",
    "  -C, --context <count>     Store-row radius for --around. Default: 20.",
    "  -n, --limit <count>        Maximum matches. Use 0 for no limit. Default: 80.",
    "      --gaps                Analyze stream silences (warmup + inter-delta gaps).",
    modeHelp("--gaps"),
    "      --request <id>        Restrict to one model request id.",
    "      --since <time>        Only events at/after epoch ms or ISO 8601 timestamp.",
    "      --until <time>        Only events at/before epoch ms or ISO 8601 timestamp.",
    "      --show-gaps           Append +<ms> since the previous printed match to each line (with --latest,",
    "                            the time back to it, so a gap is never negative). --json adds it as gapMs.",
    "      --count [type|actor]  Count every match, optionally grouped by type or actor.",
    modeHelp("--count"),
    "      --list-types          Print event type counts with the source(s) each type appears in.",
    modeHelp("--list-types"),
    "      --reconstruct <id>    Rebuild the full prompt for a request id (needs --session).",
    modeHelp("--reconstruct"),
    "      --json                Print JSON lines.",
    `      --timeout <seconds>   End the search after this long. Default: 30. Maximum: ${MAX_TIMEOUT_SECONDS}.`,
    "      --                    End of options: every later argument is the pattern; later options are not read.",
    "",
    "Recover a missed background result before rerunning work:",
    "  flywheel events search --session <sessionId> --type subagent.completed --latest --json",
    "  flywheel events search --session <workflowSessionId> --type handoff.written --latest --json",
    "  flywheel events search --session <sessionId> --type chat.entries.appended --latest --json",
    "A subagent.completed fact confirms the outcome but can contain only a preview",
    "and hash. handoff.written owns a workflow handoff; chat.entries.appended owns",
    "a notification already delivered into the parent session.",
    "",
    "Examples:",
    "  flywheel events search --session <sessionId> --errors",
    "  flywheel events search --session <sessionId> --around <position> -C 20",
    "  flywheel events search --type model.response --latest --limit 20",
    "  flywheel events search --type log.error --latest --limit 20",
    "  flywheel events search --session <sessionId> --reconstruct <requestId>",
    "  flywheel events search --session <sessionId> --gaps",
    "  flywheel events search --session <sessionId> --request <requestId> --show-gaps",
    "  flywheel events search --since 2026-06-02T18:00:00Z --count type",
    "  flywheel events search --list-types",
  ].join("\n")
}
