import { Redacted } from "effect"

import { isRecord, type UnknownRecord } from "../../../../../infra/guards/record.js"
import { hasInlineTableAncestor, quoteTomlKey, upsertSemanticAssignment } from "../../../../config/config-assignment.js"
import { moduleSelectionFromConfig } from "../../../../config/module-descriptor.js"
import { withCurrentValues, withMovedAccountSettings } from "../../../../config/conversion/retired-config-tables.js"
import { installedConfigSections, profileModuleSectionKeys } from "../../../../config/schema/config-section.js"
import { CONFIG_DEFAULTS } from "../../../../config/schema/schema.js"
import { settingDefinitions } from "../../../../config/schema/setting-definitions.js"
import { ConfigWriteError, updateConfigTextAwaited } from "../../../../config/writer.js"

/** The auth profile whose settings travel: its id on the sending computer and
 *  its id on the machine that takes them. */
export interface AdoptedProfile {
  readonly from: string
  readonly to: string
}

export interface SettingsMerge {
  readonly text: string
  /** How many settings the machine took. */
  readonly taken: number
}

/** One setting as a file states it: a value, or a table whose fields only
 *  make sense together. */
interface StatedSetting {
  readonly path: readonly string[]
  readonly value: unknown
  /** A new flywheel.toml states the default of this setting before a person chooses anything. */
  readonly seeded: boolean
}

type ProviderTable = "custom_providers" | "local_providers"
const PROVIDER_TABLES: readonly string[] = ["custom_providers", "local_providers"] satisfies readonly ProviderTable[]

/** The kernel sections keyed by project root. A root on one computer names
 *  nothing on another. */
const PROJECT_KEYED_SECTIONS: ReadonlySet<string> = new Set(["auth", "projects"])

const UNWRITABLE = "This computer's settings hold a value that the machine's flywheel.toml cannot take."

/** The part of `source`, the text of this computer's flywheel.toml, that a
 *  machine can take, as the text of a flywheel.toml. The settings that hold a
 *  secret by another rule, those of this computer or of one project, and those
 *  of every profile but `profileId` stay out, so none of them leaves this
 *  computer. What an earlier release stated in another form is read in its
 *  current one, because setup never rewrites this computer's file. Throws a
 *  `ConfigWriteError` that quotes nothing when `source` does not parse, or
 *  states a module selection or a retired setting that cannot be used. */
export function portableSettings(source: string, profileId?: string): string {
  const { text } = parsedSettings(source, "This computer's flywheel.toml is not valid TOML. Fix it, then send the settings again.")
  const config = refusing("This computer's flywheel.toml states a setting of an earlier release with a value that Flywheel cannot use. Fix it, then send the settings again.",
    () => tomlTable(withMovedAccountSettings(text, profileId === undefined ? [] : [profileId])))
  if (!moduleSelectionFromConfig(config).ok) throw new ConfigWriteError("This computer's flywheel.toml states a module selection that Flywheel cannot use. Fix it, then send the settings again.")
  const profile = profileId === undefined ? undefined : { from: profileId, to: profileId }
  return withSettings("", statedSettings(config).filter(({ path }) => pathOnMachine(path, profile) !== undefined))
}

/** Adds to the text of a machine's flywheel.toml each setting that `sent`,
 *  which `portableSettings` made, states and the machine's does not. A value
 *  that the machine's file states wins, except the one that a new file is
 *  seeded with. Profile settings travel for `profile` alone, because its id
 *  can be another one there. Throws a `ConfigWriteError` that quotes neither text
 *  when either does not parse. */
export function mergeSettings(machine: string, sent: string, profile?: AdoptedProfile): SettingsMerge {
  const current = parsedSettings(machine, "The machine's flywheel.toml is not valid TOML. Fix it on the machine, then send the settings again.")
  const offered = parsedSettings(sent, "The settings that this computer sent are not valid TOML. Send the settings again.")
  const taken = statedSettings(offered.config).flatMap((setting) => {
    const path = pathOnMachine(setting.path, profile)
    return path === undefined || keepsOwn(current.config, { ...setting, path }) ? [] : [{ ...setting, path }]
  })
  if (taken.length === 0) return { text: machine, taken: 0 }
  const text = withSettings(current.text, taken)
  parsedSettings(text, UNWRITABLE)
  return { text, taken: taken.length }
}

/** Merges `sent` into the account's flywheel.toml, as `mergeSettings` does,
 *  under the ownership that every settings write takes. Resolves with how many
 *  settings it took. Rejects, with the file unchanged, when the result would
 *  not decode. */
export async function adoptConfigSettings(sent: Redacted.Redacted<string>, options: { readonly userDataRoot: string; readonly profile?: AdoptedProfile }): Promise<number> {
  let taken = 0
  const written = await updateConfigTextAwaited((machine) => {
    const merged = mergeSettings(machine, Redacted.value(sent), options.profile)
    taken = merged.taken
    return merged.text
  }, { userDataRoot: options.userDataRoot })
  if (!written.ok) throw written.error
  return taken
}

function withSettings(text: string, settings: readonly StatedSetting[]): string {
  return settings.flatMap(({ path, value }) => fields(path, value)).reduce((next, [path, value]) => withValue(next, path, value), text)
}

/** The text of a flywheel.toml with current names, and what it states. */
interface ParsedSettings {
  readonly text: string
  readonly config: UnknownRecord
}

function parsedSettings(source: string, refusal: string): ParsedSettings {
  return refusing(refusal, () => {
    const text = withCurrentValues(source)
    return { text, config: tomlTable(text) }
  })
}

function tomlTable(text: string): UnknownRecord {
  const config: unknown = Bun.TOML.parse(text)
  if (!isRecord(config)) throw new Error("flywheel.toml must contain a TOML table")
  return config
}

/** What `read` answers, or a failure that states `refusal` alone. The original error quotes the text, which can hold a key. */
function refusing<T>(refusal: string, read: () => T): T {
  try {
    return read()
  } catch {
    throw new ConfigWriteError(refusal)
  }
}

/** The settings of `config` that can hold on another computer. */
function statedSettings(config: UnknownRecord): readonly StatedSetting[] {
  const moduleSections = new Map(installedConfigSections().map((section) => [section.key, section]))
  return settingDefinitions().flatMap((definition): readonly StatedSetting[] => {
    if (definition.kind !== "retained-section") {
      // Flywheel writes a runtime-owned value itself, about what it showed on this computer.
      const value = valueAt(config, definition.path)
      return value === undefined || definition.kind === "runtime-owned" || "machineOnly" in definition ? [] : [{ path: definition.path, value, seeded: "seed" in definition }]
    }
    const section = moduleSections.get(definition.key)
    if (PROJECT_KEYED_SECTIONS.has(definition.key) || section?.machineOnly === true) return []
    const paths = section?.protocolExposure === "secret" ? (section.portableKeys ?? []).map((key) => [definition.key, key]) : [[definition.key]]
    return paths.flatMap((path) => sectionSettings(path, valueAt(config, path)))
  })
}

function sectionSettings(path: readonly string[], value: unknown): readonly StatedSetting[] {
  if (value === undefined) return []
  if (isRecord(value) && !isOneSetting(path)) return Object.entries(value).flatMap(([key, member]) => sectionSettings([...path, key], member))
  return isProviderEntry(path) && isRecord(value) && servesThisComputerOnly(value.base_url) ? [] : [{ path, value, seeded: false }]
}

/** Whether the table at `path` is one choice: a provider's address with its
 *  models, or a role's model with its effort. */
function isOneSetting(path: readonly string[]): boolean {
  return isProviderEntry(path) || (path.length === 4 && path[0] === "profiles" && path[2] === "roles")
}

function isProviderEntry(path: readonly string[]): boolean {
  return path.length === 2 && PROVIDER_TABLES.includes(path[0] ?? "")
}

/** A loopback address names a server of the computer that reads it, so on
 *  another machine the same address reaches nothing, or another server. */
function servesThisComputerOnly(address: unknown): boolean {
  if (typeof address !== "string" || !URL.canParse(address)) return false
  const { hostname } = new URL(address)
  return hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "[::1]" || hostname === "0.0.0.0" || /^127(\.\d{1,3}){3}$/.test(hostname)
}

/** `path` with the profile's id on the machine, or undefined for a setting of a profile that is not sent. */
function pathOnMachine(path: readonly string[], profile: AdoptedProfile | undefined): readonly string[] | undefined {
  const at = path[0] === "profiles" ? 1 : path[1] === "profiles" && profileModuleSectionKeys().has(path[0] ?? "") ? 2 : undefined
  if (at === undefined) return path
  return profile !== undefined && path[at] === profile.from ? path.with(at, profile.to) : undefined
}

function keepsOwn(machine: UnknownRecord, { path, value, seeded }: StatedSetting): boolean {
  // One id names one provider, whichever of the two tables declares it.
  if (isProviderEntry(path)) return PROVIDER_TABLES.some((table) => valueAt(machine, path.with(0, table)) !== undefined)
  const own = valueAt(machine, path)
  return own !== undefined && (own === value || !seeded || own !== valueAt(CONFIG_DEFAULTS, path))
}

function valueAt(config: UnknownRecord, path: readonly string[]) {
  return path.reduce<unknown>((node, key) => isRecord(node) ? node[key] : undefined, config)
}

function fields(path: readonly string[], value: unknown): readonly (readonly [readonly string[], unknown])[] {
  return isRecord(value) ? Object.entries(value).flatMap(([key, member]) => fields([...path, key], member)) : [[path, value]]
}

/** One line of TOML for a value that was read from TOML, such as a list that holds inline tables. */
function tomlLiteral(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(tomlLiteral).join(", ")}]`
  if (isRecord(value)) return `{ ${Object.entries(value).map(([key, member]) => `${quoteTomlKey(key)} = ${tomlLiteral(member)}`).join(", ")} }`
  return JSON.stringify(value)
}

/** `source` with `value` at `path`, under a header of its own when no table there can hold it. */
function withValue(source: string, path: readonly string[], value: unknown): string {
  const literal = tomlLiteral(value)
  const table = path.slice(0, -1)
  const key = path.at(-1) ?? ""
  const tableExists = valueAt(parsedSettings(source, UNWRITABLE).config, table) !== undefined
  if (table.length === 0 || tableExists || hasInlineTableAncestor(source, path)) return upsertSemanticAssignment(source, path, literal)
  const gap = source === "" ? "" : source.endsWith("\n") ? "\n" : "\n\n"
  return `${source}${gap}[${table.map(quoteTomlKey).join(".")}]\n${quoteTomlKey(key)} = ${literal}\n`
}
