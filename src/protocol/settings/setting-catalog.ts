import { COMMAND_SEARCH_WORDS, KERNEL_COMMAND_NAMES, SETTINGS_COMMAND_ALIASES } from "../commands/command-names.js"
import { PROMPT_SECTION_SWITCHES } from "./prompt-sections.js"
import type { ModuleConfigSettingControl, ModuleProtocolRow, ModuleProviderSetting } from "../runtime/module-protocol-types.js"

/** Where a setting goes (ARCH-PROTOCOL-066, PI-INTERACTION-081, PI-INTERACTION-204).
 *
 *  1. Complete “I want to change ___”. Use the direct effect, never the owner, scope, or widget.
 *     Declare one topic here, on the module's settings contribution, or on its destination link.
 *     Only a device permission, or a screen that one host alone has, belongs to a particular host. Such a row names its
 *     `host`, and no other client shows it. Never add a client list or a second home.
 *  2. The most specific effect wins, not the first heading in display order:
 *     - Appearance & notifications: presentation and delivery. Show build changes the welcome card, not the installed build.
 *     - Sessions & storage: sessions, side questions, context compaction, retention, and disk. Recall changes agent behavior instead.
 *     - Accounts & models: Authentication connects accounts. Provider switches enable integrations. Models assigns roles
 *       and effort. Available models follows Models and limits one account's choices. A web search backend is not a model choice.
 *     - Usage & costs: metering, credits, limits, and triggers. A Copilot credit cap goes here, not with the provider.
 *       Alert thresholds also go here. How the alert arrives goes in Appearance & notifications.
 *     - Agents & workflows: coordination, guidance, asking, recall, learning, and experiments. Ask user goes here even though it is a tool.
 *     - Tools & permissions: grant or restrict external operations on files, shell, computer, network, web search, or MCP.
 *       Permission to write files goes here. What to share about a write goes in Privacy & reporting.
 *     - Privacy & reporting: what to share, attribute, or report, including training, Git attribution, and crash reports.
 *     - Remote devices: device access, pairing, and phone power. Enabling access is distinct from opening pairing.
 *     - Status & updates: app health and installation, not choosing how to display the version.
 *     - Presets & reset: whole collections only. A choice for one feature stays with that feature.
 *  3. Classify each option before grouping. Same-topic module options follow their switch. Set optionFor to the primary
 *     control's id, not its label. For example, the project binding uses auth-profile. Web search backends
 *     follow the provider choice. Different outcomes split, even under one owner. Links come first, families sort by name, and reset comes last.
 *     The shortcutRank is independent: keep existing slash positions, use gaps or append. Equal ranks keep protocol id order.
 *  4. Name the effect or action. Active profile switches, Manage profiles edits, Profile for this project binds.
 *     Declare command tokens and aliases on the matching destination. Reuse the command name for the same action.
 *     Put common task words in the description or keywords when the name misses them. Test the actual destination in search.
 *  5. Check both hosts with defaults and Minimal. Review semantic fit, not just coverage. There is no default or miscellaneous topic.
 *     If no boundary fits, agree on a new named boundary and a counterexample before adding it here. Add examples, update the
 *     order test and bump the protocol version when the wire vocabulary changes.
 *  6. Quick access is a fixed index of at most five destinations, not a topic or a second control (PI-INTERACTION-207).
 *     Link only frequent or hard-to-find tasks without an equally convenient, obvious route. The prompt bar already
 *     covers model and effort. Use the existing screen row or register the report in its protocol module, never its switch.
 *     Check the order with modules on and off. Do not change search results or slash ranks. */
export const SETTING_TOPICS = [
  "Appearance & notifications",
  "Sessions & storage",
  "Accounts & models",
  "Usage & costs",
  "Agents & workflows",
  "Tools & permissions",
  "Privacy & reporting",
  "Remote devices",
  "Status & updates",
  "Presets & reset",
] as const

export type SettingTopic = (typeof SETTING_TOPICS)[number]

const EXAMPLES = {
  "Appearance & notifications": "Theme, header, colours, thinking, notifications, show build",
  "Sessions & storage": "Sessions, side questions, compaction, cleanup, disk space",
  "Accounts & models": "Sign in, switch profiles, choose providers, models and effort",
  "Usage & costs": "Subscription usage, credit limits and alert thresholds",
  "Agents & workflows": "Delegation, questions, skills, learning, recall, experiments",
  "Tools & permissions": "Files, Bash, computer use, web search and MCP servers",
  "Privacy & reporting": "Training, Git attribution and crash reports",
  "Remote devices": "Remote access, pairing and keeping this machine awake",
  "Status & updates": "Version, connection health and automatic updates",
  "Presets & reset": "Full, Minimal and reset to defaults",
} satisfies { readonly [Topic in SettingTopic]: string }

/** `chat` follows the selected write scope. `profile` names the profile being edited.
 *  Only account-wide controls and destinations without a narrower target are unmarked. */
export type SettingScope = "account" | "project" | "profile" | "chat"

/** The client host whose own behavior a row describes, or that alone has the screen that a row opens. */
export type SettingHost = "terminal" | "browser"

/** The common placement of a protocol or host destination. Its owner supplies the live value and action. */
export interface SettingLink {
  readonly id: string
  readonly topic: SettingTopic
  readonly label: string
  readonly tokens?: readonly string[]
  readonly description?: string
  readonly hint?: string
}

type CatalogRowDeclaration = {
  readonly topic: SettingTopic
  readonly label: string
  readonly description: string
  readonly keywords?: string
  readonly tokens?: readonly string[]
  readonly scope: SettingScope
  /** The only host that shows the row. Absent for a row of every host. */
  readonly host?: SettingHost
  /** The persisted setting the row presents, by its definition id. */
  readonly setting?: string
  /** Catalog id of the control that starts this family. */
  readonly optionFor?: string
} & (
  | { readonly control: "switch" | "choice" | "number"; readonly shortcutRank: number }
  | { readonly control: "screen" | "action" }
)

export const COMPATIBLE_RENDERING_MODES = ["auto", "on", "off"] as const
export const SESSION_LIST_PREVIEWS = [5, 10] as const
export const SESSION_LIST_SIDES = ["right", "left"] as const
export const PR_WATCH_DEFAULTS = ["green", "merged"] as const
export const PR_WATCH_LABELS = { green: "Green", merged: "Merged" } as const

const ROWS = {
  "auth-profile": { topic: "Accounts & models", shortcutRank: 10, tokens: ["profile"], keywords: "switch profiles chats", label: KERNEL_COMMAND_NAMES.profile, description: "Switch the profile for this session, new sessions or both.", control: "choice", scope: "chat" },
  "project-profile": { topic: "Accounts & models", shortcutRank: 20, keywords: "project profile pin", optionFor: "auth-profile", label: "Profile for this project", description: "Use one profile for this project, or follow the active one.", control: "choice", scope: "project" },
  "show-build": { setting: "showBuild", topic: "Appearance & notifications", shortcutRank: 30, keywords: "version", label: "Show build", description: "Show the build ID on the welcome card.", control: "switch", scope: "account" },
  "git-ai-attribution": { setting: "gitAiAttribution", topic: "Privacy & reporting", shortcutRank: 40, keywords: "co-author credit", label: "Git AI attribution", description: "Mark commits made under the active profile as AI-assisted.", control: "switch", scope: "profile" },
  models: { topic: "Accounts & models", tokens: ["model", "effort"], keywords: "reasoning chats", label: KERNEL_COMMAND_NAMES.model, description: "Choose each role's model and effort, for a session or the defaults.", control: "screen", scope: "profile" },
  "available-models": { topic: "Accounts & models", optionFor: "models", tokens: ["available"], keywords: "provider models offered models select deselect enable disable", label: KERNEL_COMMAND_NAMES.available, description: "Choose which models Flywheel can use from a provider account.", control: "screen", scope: "profile" },
  authentication: { topic: "Accounts & models", tokens: ["auth", ...SETTINGS_COMMAND_ALIASES.auth], keywords: "log in credentials billing providers", label: KERNEL_COMMAND_NAMES.auth, description: "Sign in to a model provider, add an API key, or review paid use.", control: "screen", scope: "profile" },
  "auth-profiles": { topic: "Accounts & models", keywords: "add profile auth profiles", label: "Manage profiles", description: "Create, rename or delete a profile.", control: "screen", scope: "account" },
  "allow-training-routes": { setting: "allowTrainingRoutes", topic: "Privacy & reporting", shortcutRank: 50, keywords: "data sharing", label: "Allow training routes", description: "Use model routes whose providers may train on what you send.", control: "switch", scope: "profile" },
  status: { topic: "Status & updates", label: KERNEL_COMMAND_NAMES.status, description: "See the version, model, spend, and project details.", control: "screen", scope: "account" },
  theme: { topic: "Appearance & notifications", keywords: "dark light colours", tokens: ["theme"], label: KERNEL_COMMAND_NAMES.theme, description: "Choose the interface color theme.", control: "screen", scope: "account", setting: "theme" },
  header: { topic: "Appearance & notifications", keywords: "status line widgets readings tabs branch pull request ci", tokens: ["header", ...SETTINGS_COMMAND_ALIASES.header], label: KERNEL_COMMAND_NAMES.header, description: "Choose what the header shows, and in what order.", control: "screen", scope: "project", setting: "header" },
  "show-thinking": { topic: "Appearance & notifications", shortcutRank: 70, keywords: "reasoning", label: "Show thinking", description: "Show the model's thinking as text in the transcript.", control: "switch", scope: "account", setting: "showThinking" },
  "write-syntax-theme": { topic: "Appearance & notifications", shortcutRank: 80, keywords: "highlighting files that agents write", label: "Write syntax theme", description: "Code colors in the Write preview.", control: "choice", scope: "account", setting: "writeSyntaxTheme" },
  "diff-colors": { topic: "Appearance & notifications", shortcutRank: 90, keywords: "diff colours", label: "Diff colors", description: "Use the colors of the theme, or standard green and red.", control: "choice", scope: "account", setting: "diffColors" },
  "compatible-rendering": { topic: "Appearance & notifications", shortcutRank: 95, label: "Compatible rendering", description: "Connect broken borders in Terminal.app. For the terminal only.", control: "choice", scope: "account", setting: "compatibleRendering" },
  "session-list-preview": { topic: "Appearance & notifications", shortcutRank: 98, keywords: "drawer sidebar size recent", label: "Session list preview", description: "Show 5 or 10 sessions per project, always including all active ones.", control: "choice", scope: "account", setting: "sessionListPreview" },
  "session-list-side": { topic: "Appearance & notifications", shortcutRank: 96, keywords: "drawer sidebar position", label: "Session list side", description: "Open the terminal's session list at the right or the left.", control: "choice", scope: "account", setting: "sessionListSide" },
  "reduce-motion": { topic: "Appearance & notifications", shortcutRank: 97, keywords: "animation slide", label: "Reduce motion", description: "Show the terminal's session list at once, without its slide.", control: "switch", scope: "account", setting: "reduceMotion" },
  font: { topic: "Appearance & notifications", tokens: ["font"], label: KERNEL_COMMAND_NAMES.font, description: "Install the Monaspace Argon font for the terminal.", control: "action", scope: "account" },
  "auto-install": { topic: "Status & updates", shortcutRank: 100, keywords: "upgrade", label: "Automatic updates", description: "Install new Flywheel releases automatically.", control: "switch", scope: "account", setting: "autoInstall" },
  "proactive-compaction-threshold": { topic: "Sessions & storage", shortcutRank: 110, keywords: "compaction threshold", label: "Auto compact at", description: "Compact a session at this many tokens. 0 turns it off.", control: "number", scope: "account", setting: "proactiveCompactionThreshold" },
  "idle-compaction": { topic: "Sessions & storage", shortcutRank: 120, keywords: "cleanup chats", label: "Idle compaction", description: "Compact a large idle session before its cache expires.", control: "switch", scope: "account", setting: "idleCompaction" },
  "auto-delete-session-days": { setting: "autoDeleteSessionDays", topic: "Sessions & storage", shortcutRank: 130, keywords: "retention cleanup old chats", label: "Auto-delete unused sessions", description: "Permanently delete a session after this many unused days. 0 turns it off.", control: "number", scope: "project" },
  "project-data": { setting: "projectData", topic: "Sessions & storage", shortcutRank: 135, keywords: "folder location directory move central chats", label: "Project data", description: "Where each project's sessions and memory are. A move cannot be undone.", control: "choice", scope: "account" },
  "capability-preset": { topic: "Presets & reset", shortcutRank: 140, label: "Capabilities preset", description: "Full turns on the default features. Minimal turns all of them off.", control: "choice", scope: "account" },
  "monitor-prs-until": { setting: "monitorPrsUntil", topic: "Agents & workflows", shortcutRank: 145, keywords: "GitHub pull requests watches", label: "Monitor PRs until", description: "Stop new watches at passing checks or merge. Never merge a PR.", control: "choice", scope: "project" },
  "workflow-mode": { topic: "Agents & workflows", shortcutRank: 150, label: "Workflow mode", description: "Let agents start workflows, ask first, or work without workflows.", control: "choice", scope: "account" },
  "disabled-prompt-sections": { topic: "Agents & workflows", keywords: `prompt sections ${PROMPT_SECTION_SWITCHES.map(({ name }) => name).join(" ")}`, label: "Built-in instructions", description: "Turn off parts of the instructions that Flywheel gives its agents.", control: "screen", scope: "account", setting: "disabledPromptSections" },
  "allow-persistent-processes": { topic: "Tools & permissions", shortcutRank: 180, keywords: "background server", label: "Allow persistent processes", description: "Let chosen processes keep running after Flywheel ends. You must stop them.", control: "switch", scope: "account", setting: "allowPersistentProcesses" },
  "shell-write-guard": { topic: "Tools & permissions", shortcutRank: 170, keywords: "shell permissions", optionFor: "module-switch:bash", label: "Restrict Bash writes", description: "Block known writes outside the project, worktrees, and .flywheel folders.", control: "switch", scope: "account", setting: "shellWriteGuard" },
  "web-search-provider": { topic: "Tools & permissions", shortcutRank: 200, keywords: "backend", optionFor: "module-switch:web", label: "Web search provider", description: "The web search that Flywheel tries first.", control: "choice", scope: "account", setting: "webSearchProvider" },
  sessions: { topic: "Sessions & storage", keywords: "history reopen chats", label: KERNEL_COMMAND_NAMES.sessions, description: "Browse, resume, and delete sessions.", control: "screen", scope: "account" },
  projects: { host: "terminal", topic: "Sessions & storage", tokens: ["projects"], keywords: "folder directory size", label: KERNEL_COMMAND_NAMES.projects, description: "See each project's folder and data, and move or delete it.", control: "screen", scope: "account" },
  "reset-defaults": { topic: "Presets & reset", keywords: "restore", label: "Reset to defaults", description: "Set shared settings back to their defaults.", control: "action", scope: "account" },
} as const satisfies { readonly [id: string]: CatalogRowDeclaration }

type Rows = typeof ROWS
export type SettingRowId = keyof Rows

/** One row of the catalog, with its id. */
export type SettingCatalogRow<Id extends SettingRowId = SettingRowId> = { readonly [K in Id]: Rows[K] & { readonly kind: "row"; readonly id: K } }[Id]

/** The rows that `Host` shows. */
type SettingRowIdOn<Host extends SettingHost> = { readonly [K in SettingRowId]: Rows[K] extends { readonly host: Exclude<SettingHost, Host> } ? never : K }[SettingRowId]

const isOn = <Host extends SettingHost>(host: Host) => (row: SettingCatalogRow): row is SettingCatalogRow<SettingRowIdOn<Host>> => !("host" in row) || row.host === host

/** The catalog row of `id`. */
export function settingCatalogRow<Id extends SettingRowId>(id: Id): SettingCatalogRow<Id> {
  // SAFETY: `ROWS[id]` is the declaration under `id`, so the spread with `id` is exactly the row of `Id`; the generic index erases that correlation.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: generic index of a const table
  return { ...ROWS[id], kind: "row", id } as SettingCatalogRow<Id>
}

// SAFETY: ROWS is the closed, local declaration table above.
// oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: Object.keys erases literal keys
const SETTING_ROWS = (Object.keys(ROWS) as SettingRowId[]).map(settingCatalogRow)

/** Both clients put enabled module reports before these shared screens. */
export const SETTINGS_INDEX = {
  quick: "Quick access",
  all: "All settings",
  screens: [settingCatalogRow("authentication"), settingCatalogRow("available-models")],
} as const

/** A module's existing report, separate from the control that enables the module. */
export interface QuickAccessSurface {
  readonly kind: "surface"
  readonly id: string
  readonly label: string
  readonly description: string
  readonly scope: SettingScope
}

/** Every client implements every fixed setting that its host shows. */
export type SettingRenderers<R, Host extends SettingHost> = {
  readonly [K in SettingRowIdOn<Host>]: (entry: SettingCatalogRow<K>) => readonly R[]
}

/** Render fixed entries through a complete renderer table, in catalog order. */
export function renderSettingEntries<R, Host extends SettingHost>(entries: readonly SettingCatalogRow<SettingRowIdOn<Host>>[], renderers: SettingRenderers<R, Host>): readonly R[] {
  return entries.flatMap((entry) => {
    // SAFETY: the mapped table pairs each id with its own entry; indexing erases the correlation.
    // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: lookup in a mapped renderer table
    const render = renderers[entry.id] as (entry: SettingCatalogRow<SettingRowIdOn<Host>>) => readonly R[]
    return render(entry)
  })
}

/** The id of every row that changes one value in place. */
export type InPlaceSettingRowId = { readonly [K in SettingRowId]: Rows[K]["control"] extends "switch" | "choice" | "number" ? K : never }[SettingRowId]

/** The setting ids the catalog presents. */
export type SettingCatalogSettingId = { readonly [K in SettingRowId]: Rows[K] extends { readonly setting: infer S extends string } ? S : never }[SettingRowId]

/** The row that presents the persisted setting `setting`. */
export function settingCatalogRowFor(setting: SettingCatalogSettingId): SettingCatalogRow {
  const found = SETTING_ROWS.find((entry) => "setting" in entry && entry.setting === setting)
  if (found === undefined) throw new Error(`No catalog row presents ${setting}`)
  return found
}

type ModuleEntry = SettingLink & { readonly module: ModuleProtocolRow; readonly shortcutRank: number } & (
  | { readonly kind: "switch"; readonly scope: "account"; readonly keywords: string }
  | { readonly kind: "config"; readonly scope: "account" | "profile"; readonly setting: ModuleConfigSettingControl }
  | { readonly kind: "provider"; readonly scope: "profile"; readonly setting: ModuleProviderSetting }
)

type LinkEntry<Link extends SettingLink> = SettingLink & { readonly kind: "link"; readonly scope: "account"; readonly link: Link }
export type SettingCatalogEntry<Host extends SettingHost = SettingHost, Link extends SettingLink = SettingLink> = SettingCatalogRow<SettingRowIdOn<Host>> | ModuleEntry | LinkEntry<Link>

/** Each switch remains reachable when off. Its options exist only while effective, each at its own topic and scope. */
function moduleEntries(host: SettingHost, modules: readonly ModuleProtocolRow[]): ModuleEntry[] {
  const entries: ModuleEntry[] = []
  for (const module of modules) {
    const control = module.setting
    if (control?.control !== "binary") continue
    const { shortcutRank } = control
    entries.push({ kind: "switch", id: `module-switch:${module.id}`, module, scope: "account", keywords: module.id, label: control.label, description: control.description, topic: control.topic, shortcutRank })
    if (!module.effective) continue
    for (const setting of module.configSettings ?? []) {
      if (setting.host !== undefined && setting.host !== host) continue
      const key = "section" in setting ? `${setting.section}.${setting.key}` : setting.setting
      const scope = setting.control === "config-number-list" ? setting.scope ?? "account" : "account"
      entries.push({ kind: "config", id: `module-setting:${key}`, module, setting, scope, label: setting.label, description: setting.description, topic: setting.topic, shortcutRank })
    }
    for (const setting of module.providerSettings ?? []) {
      entries.push({ kind: "provider", id: `provider-setting:${setting.providerId}:${setting.key}`, module, setting, scope: "profile", label: setting.label, description: setting.description, topic: setting.topic, shortcutRank: 60 })
    }
  }
  return entries
}

function orderBand(entry: SettingCatalogEntry): number {
  if (entry.kind === "link" || (entry.kind === "row" && entry.control === "screen")) return 0
  return entry.id === "reset-defaults" ? 2 : 1
}

function family(entry: SettingCatalogEntry, labels: ReadonlyMap<string, string>): readonly [name: string, position: number] {
  if ("optionFor" in entry) return [labels.get(entry.optionFor) ?? entry.label, 1]
  if ("module" in entry && entry.module.setting?.topic === entry.topic) {
    const control = entry.module.setting
    if (control.providerKind === "web-search") {
      const provider = ROWS["web-search-provider"]
      return [labels.get(provider.optionFor) ?? provider.label, 2]
    }
    return [control.label, entry.kind === "switch" ? 0 : 1]
  }
  return [entry.label, 0]
}

function displayOrder<Entry extends SettingCatalogEntry>(entries: Entry[]): Entry[] {
  const labels = new Map(entries.map((entry) => [entry.id, entry.label]))
  return entries.sort((left, right) => {
    const [leftFamily, leftPosition] = family(left, labels)
    const [rightFamily, rightPosition] = family(right, labels)
    return orderBand(left) - orderBand(right)
      || leftFamily.localeCompare(rightFamily, "en")
      || leftPosition - rightPosition
      || left.label.localeCompare(right.label, "en")
  })
}

/** The topic index and its fixed rows. Use `settingSections` for a live client. */
export const SETTING_SECTIONS = SETTING_TOPICS.map((title) => ({
  title,
  description: EXAMPLES[title],
  entries: displayOrder(SETTING_ROWS.filter((entry) => entry.topic === title)),
}))

/** Lay out all available rows in task order. Supply protocol and host destinations together in `links`.
 *  Key sections by title and entries by id. A profile editor also keys its draft by the active profile. */
export function settingSections<Host extends SettingHost, Link extends SettingLink = SettingLink>(host: Host, modules: readonly ModuleProtocolRow[], links: readonly Link[] = []) {
  const dynamic: (ModuleEntry | LinkEntry<Link>)[] = moduleEntries(host, modules)
  for (const link of links) {
    const description = link.description ?? link.hint
    dynamic.push({
      kind: "link", id: `module:${link.id}`, label: link.label, topic: link.topic, link, scope: "account",
      ...(description === undefined ? {} : { description }),
      ...(link.tokens === undefined ? {} : { tokens: link.tokens }),
    })
  }
  return SETTING_SECTIONS.map(({ title, description, entries }) => ({
    title,
    description,
    entries: displayOrder([...entries.filter(isOn(host)), ...dynamic.filter((entry) => entry.topic === title)]),
  }))
}

/** Browser in-place rows only, in slash order. Keep the protocol order within each rank, including a switch's own options. */
export function settingShortcuts(modules: readonly ModuleProtocolRow[]) {
  const fixed = SETTING_ROWS.filter((entry): entry is SettingCatalogRow<InPlaceSettingRowId> => "shortcutRank" in entry)
  return [...fixed, ...moduleEntries("browser", modules)].sort((left, right) => left.shortcutRank - right.shortcutRank)
}

interface SearchableSetting {
  readonly label: string
  readonly topic: string
  readonly keywords?: string
  readonly description?: string
  readonly tokens?: readonly string[]
  readonly scopeMark?: string | undefined | (() => string | undefined)
}

const keywordsByToken = new Map<string, string>([
  ...Object.entries(COMMAND_SEARCH_WORDS),
  ...SETTING_ROWS.flatMap(entry => "tokens" in entry && "keywords" in entry ? entry.tokens.map(token => [token, entry.keywords] as const) : []),
])

/** Commands inherit task words from their Settings destination. */
function settingSearchDetails(row: SearchableSetting) {
  const mark = typeof row.scopeMark === "function" ? row.scopeMark() : row.scopeMark
  const token = row.tokens?.[0]
  const keywords = row.keywords || (token && keywordsByToken.get(token))
  return [row.tokens?.join(" "), keywords, row.description, mark].join(" ").toLowerCase()
}

function settingRanker(query: string) {
  const terms = query.split(/\s+/)
  // A plural task ("files") names File tools before a suffix in "profiles".
  const singular = query.endsWith("s") ? query.slice(0, -1) : undefined
  const matchesAll = (text: string) => terms.every((term) => text.includes(term))
  return (row: SearchableSetting) => {
    const label = row.label.toLowerCase()
    if (label === query || row.tokens?.includes(query)) return 0
    if (label.startsWith(query) || (singular && label.startsWith(`${singular} `))) return 1
    if (matchesAll(label)) return 2
    const details = settingSearchDetails(row)
    // A task like "rename profile" can combine a verb with a name. Without
    // a name match, require a phrase, not unrelated words in a long description.
    if (details.includes(query) || (terms.some((term) => label.includes(term)) && matchesAll(`${label} ${details}`))) return 3
    return matchesAll(row.topic.toLowerCase()) ? 4 : undefined
  }
}

/** The text that a Settings or command search compares: a leading slash and letter case do not count (PI-INTERACTION-206). */
export function searchText(input: string): string {
  return input.trim().replace(/^\//, "").trimStart().toLowerCase()
}

/** Search visible destinations across topics. Return the original rows, keeping display order for ties. */
export function searchSettings<Row extends SearchableSetting>(rows: readonly Row[], input: string): readonly Row[] {
  const query = searchText(input)
  if (!query) return rows
  const rank = settingRanker(query)
  const matches: { row: Row; score: number }[] = []
  for (const row of rows) {
    const score = rank(row)
    if (score !== undefined) matches.push({ row, score })
  }
  return matches.sort((left, right) => left.score - right.score).map(({ row }) => row)
}

/** Explain a match only when removing the aliases would hide this command.
 * The terminal also accepts loose abbreviations after the ranked matches. */
export function commandAliasHint(row: SearchableSetting, input: string, loose?: (name: string) => boolean): string | undefined {
  const [id, ...aliases] = row.tokens ?? []
  const query = searchText(input)
  if (!id || !aliases.length || !query) return undefined
  const rank = settingRanker(query)
  if (rank({ ...row, tokens: [id] }) !== undefined) return undefined
  const alias = aliases.find(name => rank({ ...row, tokens: [id, name] }) !== undefined)
    ?? (loose && !loose(id) && !loose(row.label) ? aliases.find(loose) : undefined)
  return alias ? `also /${alias}` : undefined
}

/** Search a command menu. `tokens` holds each command's name and aliases, which a person types,
 *  so every match on one leads the title and description matches (PI-INTERACTION-221). */
export function searchCommands<Row extends SearchableSetting>(rows: readonly Row[], input: string): readonly Row[] {
  const query = searchText(input)
  const nameRank = ({ tokens = [] }: Row) => {
    if (tokens.includes(query)) return 0
    if (tokens.some((token) => token.startsWith(query))) return 1
    return tokens.some((token) => token.includes(query)) ? 2 : 3
  }
  return query ? searchSettings(rows, input).toSorted((left, right) => nameRank(left) - nameRank(right)) : rows
}
