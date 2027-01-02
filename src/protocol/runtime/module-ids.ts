import { Schema } from "effect"
import { isOneOf } from "../../infra/guards/is-one-of.js"

/** The optional-capability vocabulary (ARCH-STRUCTURE-010) and the pure set operations
 *  over it, and nothing else.
 *
 *  Module identity and module implementation are different things with
 *  different reach. An id is a name on the wire, in a config file, and in a
 *  persisted selection; an implementation is tools, providers, and the runtime
 *  graph behind them. Keeping the vocabulary here means a reader of the
 *  vocabulary reads only the vocabulary.
 *
 *  That reach is the reason this module exists. `runtime-protocol-schemas.ts`
 *  names module ids, and deriving the vocabulary from the registry made the
 *  wire schema's value-import closure the whole registry: 247 modules, down to
 *  the file tools and their Bun bindings. Sourcing it here makes that closure
 *  20 modules of pure schema, which is what the wire actually is. It is what
 *  lets a client that is not Bun, such as an editor extension host, hold the
 *  protocol types at all.
 *
 *  The list is stated rather than derived, so the registry and the wire could
 *  drift. They cannot drift silently: the registry in
 *  `orchestration/modules.ts` carries a bidirectional compile-time proof
 *  against this vocabulary, on that side of the boundary so this package never
 *  names an orchestration path. */
export const MODULE_IDS = [
  "ask-user",
  "background-commands",
  "bash",
  "bug-reports",
  "catch-up",
  "cloud-agents",
  "code-mode",
  "computer-use",
  "context-view",
  "definition-overrides",
  "development",
  "discovery",
  "experiments",
  "file-tools",
  "github-status",
  "image-generation",
  "learning",
  "mcp",
  "papercuts",
  "persistent-mode",
  "project-notifications",
  "provider-anthropic-api",
  "provider-chatgpt",
  "provider-claude-agent-sdk",
  "provider-deepseek",
  "provider-fireworks-nexus",
  "provider-github-copilot",
  "provider-google-antigravity",
  "provider-google-api",
  "provider-google-vertex",
  "provider-omp-pass",
  "provider-openai-api",
  "provider-opencode-go",
  "provider-openrouter",
  "provider-supergrok",
  "recall",
  "reclaim-storage",
  "remote",
  "review",
  "side-question",
  "skills",
  "spotlight",
  "subagents",
  "subscription-usage",
  "triggers",
  "web",
  "web-chatgpt",
  "web-exa",
  "workflows",
] as const

export type ModuleId = (typeof MODULE_IDS)[number]

/** The modules that stay off until a person turns them on (PI-CAP-002). Every other module is on by default. A
 *  configuration records a default-off module that the person turned on in `enabled_modules`, and a default-on module
 *  that the person turned off in `disabled_modules` (ARCH-STRUCTURE-024). */
export const DEFAULT_OFF_MODULE_IDS = ["provider-google-antigravity"] as const satisfies readonly ModuleId[]

/** The selection of a configuration that states no module decision. */
export const DEFAULT_MODULE_IDS: readonly ModuleId[] = MODULE_IDS.filter((id) => !isDefaultOffModule(id))

/** Whether `id` names a module that stays off until a person turns it on. */
export function isDefaultOffModule(id: string): boolean {
  return isOneOf(DEFAULT_OFF_MODULE_IDS, id)
}

export const ModuleIdSchema = Schema.Literals(MODULE_IDS)

export const EMPTY_MODULE_IDS: readonly ModuleId[] = Object.freeze([])

/** What each preset writes (PI-CAP-005), which the runtime writes and every client reads back: Full turns every
 *  default-on module on, leaves each default-off module off (PI-CAP-002), and sets Workflows to On; Minimal turns every
 *  module off. */
export const MODULE_PRESETS = {
  minimal: { moduleIds: EMPTY_MODULE_IDS, workflowsMode: "off" },
  full: { moduleIds: DEFAULT_MODULE_IDS, workflowsMode: "on" },
} as const

/** The members of `selected` that are module ids, in vocabulary order. */
export function canonicalModuleIds(selected: Iterable<string>): readonly ModuleId[] {
  const members = new Set(selected)
  return MODULE_IDS.filter((id) => members.has(id))
}

export function missingModuleIds<const Required extends string>(required: readonly Required[], selected: readonly ModuleId[]): readonly Required[] {
  const enabled = new Set<string>(selected)
  return required.filter((id, index) => required.indexOf(id) === index && !enabled.has(id))
}

/** Why work that needs these modules cannot run, and how a person turns them
 *  on. Every refusal and omission that a disabled module causes uses these
 *  words, so a person, or a model that relays the reason, meets the same
 *  instruction wherever a module is off. */
export function moduleDisabledReason(missing: readonly string[]): string {
  const [verb, pronoun] = missing.length === 1 ? ["is", "it"] : ["are", "them"]
  const defaultOff = missing.filter(isDefaultOffModule)
  const defaultOn = missing.filter((id) => !isDefaultOffModule(id))
  const advice = [
    ...(defaultOn.length === 0 ? [] : [`remove ${defaultOff.length === 0 ? pronoun : defaultOn.join(", ")} from disabled_modules`]),
    ...(defaultOff.length === 0 ? [] : [`add ${defaultOn.length === 0 ? pronoun : defaultOff.join(", ")} to enabled_modules`]),
  ].join(" and ")
  return `${missing.join(", ")} ${verb} turned off. Turn ${pronoun} on in Settings, or ${advice} in flywheel.toml`
}

/** Converts an effective module selection to the canonical persisted opt-out list: the default-on modules it leaves off. */
export function persistedDisabledModuleIds(selected: readonly string[]): readonly ModuleId[] {
  const enabled = new Set(selected)
  return DEFAULT_MODULE_IDS.filter((id) => !enabled.has(id))
}

/** Converts an effective module selection to the canonical persisted opt-in list: the default-off modules it turns on. */
export function persistedEnabledModuleIds(selected: readonly string[]): readonly ModuleId[] {
  const enabled = new Set(selected)
  return DEFAULT_OFF_MODULE_IDS.filter((id) => enabled.has(id))
}
