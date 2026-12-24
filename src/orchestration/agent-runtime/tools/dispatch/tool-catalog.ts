import { composeModules } from "../../../../infra/definitions/module-descriptor.js"
import { moduleDisabledReason } from "../../../../protocol/runtime/module-ids.js"
import { personaToolEntries, registrationNamed, toolRegistryFromComposition, type ToolRegistry } from "./tool-registry.js"
import type { RuntimeToolInput, ShellCommand } from "../types.js"
import { installedModules, validateModuleFactPrefixes, type FirstPartyModule, type FirstPartyModuleComposition } from "../../../module-contract/module-catalog.js"

/** One metadata registry per catalog. The catalog is fixed for the realm, so
 *  the complete registry derived from it is a value every reader shares rather
 *  than a composition each planner, dispatcher, or migration rebuilds. */
const registries = new WeakMap<readonly FirstPartyModule[], ToolRegistry>()

/** All installed tool metadata for schemas, personas, and historical display.
 * Validates descriptor ownership and preserves execution registry ordering.
 * Provider credentials belong to runtime composition, not metadata reads. */
export function createToolRegistry(modules: readonly FirstPartyModule[] = installedModules()): ToolRegistry {
  const held = registries.get(modules)
  if (held !== undefined) return held
  validateModuleFactPrefixes(modules)
  const composition: FirstPartyModuleComposition = composeModules(modules)
  const registry = toolRegistryFromComposition(composition)
  registries.set(modules, registry)
  return registry
}

/** The shell command and absolute directory of a call to the registration
 *  that a provider-visible or recorded name calls, judged against
 *  `executionCwd`. Undefined for a call that is not a shell command. Live
 *  dispatch and history readers both read it here, so a recorded call means
 *  what it meant when it ran. */
export function shellCommandOf(name: string, input: Readonly<RuntimeToolInput>, executionCwd: string): ShellCommand | undefined {
  return registrationNamed(name, createToolRegistry())?.shellCommand?.(input, executionCwd)
}

/** The tool whose function scripts call by `name`, such as `read` for `Bun.file`. */
export function toolOfScriptFunction(name: string): string | undefined {
  return [...createToolRegistry().values()].find(({ scriptFunction }) => scriptFunction === name)?.tool
}

/** Whether a cut `call` can run again with its admitted `input` (`ToolRegistration.safeToRepeat`). A call of a function
 *  that only scripts call carries its registration id. False for a name of no registration, such as an external tool. */
export function safeToRepeat({ name, registrationId }: { readonly name: string; readonly registrationId?: string }, input: Readonly<RuntimeToolInput>): boolean {
  const registry = createToolRegistry()
  const safe = (registrationId === undefined ? registrationNamed(name, registry) : registry.get(registrationId))?.safeToRepeat
  return typeof safe === "function" ? safe(input) : safe === true
}

/** Why `selection` leaves the tool of the tool term `term` off, in the words
 *  that every refusal for a disabled module uses, or undefined while the
 *  module that contributes the tool and every module that it needs are on.
 *  It reads installed contributions and the installed catalog, because a
 *  selection registers no tool of a module that it leaves off. */
export function disabledToolReason(term: string, selection: Pick<FirstPartyModuleComposition, "enabledModuleIds" | "installedContributions">): string | undefined {
  const enabled = new Set<string>(selection.enabledModuleIds)
  const owner = selection.installedContributions.find((contribution) => contribution.domain === "tools" && contribution.value.name === term)?.module
  const needed = new Set([...owner === undefined ? [] : [owner], ...registrationNamed(term, createToolRegistry())?.capabilities ?? []])
  const missing = [...needed].filter((id) => !enabled.has(id))
  return missing.length > 0 ? moduleDisabledReason(missing) : undefined
}

export function installedPersonaToolEntries(): ReturnType<typeof personaToolEntries> {
  return personaToolEntries(createToolRegistry())
}
