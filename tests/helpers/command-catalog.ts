import { builtInCommandDeclarations, builtInCommandDescriptor, offCommandDescriptors } from "../../src/orchestration/app-service/definitions/commands/kernel-commands.js"
import { canonicalModuleIds, MODULE_PRESETS } from "../../src/protocol/runtime/module-ids.js"
import { SHIPPED_MODULES } from "../../scripts/shipped-modules.js"
import { DEVELOPMENT_MODULES } from "../../src/orchestration/development-modules.js"
import { composeFirstPartyModules } from "../../src/orchestration/module-contract/module-composition.js"
import type { FirstPartyModuleComposition } from "../../src/orchestration/module-contract/module-catalog.js"
import type { BuiltInCommandDescriptor } from "../../src/protocol/commands/command-catalog-protocol-types.js"
import { commandSpecs } from "../../src/tui/commands/command-catalog.js"
import { buildCommandDefinitions } from "../../src/tui/commands/command-definitions.js"
import type { CommandSpec } from "../../src/tui/commands/command-types.js"
import type { Keymap } from "../../src/tui/terminal/keymap/keymap.js"

/** The descriptors the runtime catalog publishes for one module composition,
 *  every installed module on by default. */
export function publishedCommands(modules: FirstPartyModuleComposition = composeFirstPartyModules()): readonly BuiltInCommandDescriptor[] {
  return builtInCommandDeclarations(modules).map(builtInCommandDescriptor)
}

/** Catalogs shared by the mounted terminal palette and both web layouts. */
export function commandCatalogs() {
  const source = [...SHIPPED_MODULES, ...DEVELOPMENT_MODULES]
  return [
    { name: "full", modules: SHIPPED_MODULES, enabled: MODULE_PRESETS.full.moduleIds },
    { name: "minimal", modules: SHIPPED_MODULES, enabled: MODULE_PRESETS.minimal.moduleIds },
    { name: "source", modules: source, enabled: source.map(module => module.id) },
  ].map(({ name, modules, enabled }) => {
    const disabled = modules.map(module => module.id).filter(id => !enabled.includes(id))
    const selection = composeFirstPartyModules(modules, disabled)
    return {
      name, moduleIds: canonicalModuleIds(selection.enabledModuleIds),
      catalog: { revision: 1, builtInCommands: publishedCommands(selection), offCommands: offCommandDescriptors(selection) },
    }
  })
}

/** The terminal's command list as presentation data for the given published
 *  descriptors. */
export function buildCommandCatalog(chordFor: Keymap["chordFor"], builtInCommands: readonly BuiltInCommandDescriptor[] = []): readonly CommandSpec[] {
  return commandSpecs(buildCommandDefinitions(chordFor, builtInCommands))
}
