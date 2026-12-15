import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { RuntimeCommandCatalogResultSchema } from "../../../../../../src/protocol/commands/command-catalog-protocol-schemas.js"
import type { ModuleId, FirstPartyModuleComposition } from "../../../../../../src/orchestration/module-contract/module-catalog.js"
import { composeRealmModuleSnapshot } from "../../../../../../src/orchestration/module-contract/module-composition.js"
import { createCommandCatalogProjection } from "../../../../../../src/orchestration/app-service/definitions/commands/command-catalog-projection.js"
import { composeModules } from "../../../../../../src/infra/definitions/module-descriptor.js"
import { fixedDefinitions, repoModules } from "../../../../../helpers/project-definitions.js"
import { availabilityOwner } from "../../model-assignment-service-fixtures.js"

/** The built-in commands the catalog publishes while `modules` are enabled. */
async function publishedBuiltIns(modules: FirstPartyModuleComposition) {
  const catalog = createCommandCatalogProjection({
    definitions: fixedDefinitions(),
    availability: await availabilityOwner([]),
    moduleSelection: () => modules,
    publish: () => {},
    watch: { bind: () => {} },
  })
  const snapshot = { ...catalog.snapshot(), snapshotPosition: 1 }
  await catalog.dispose()
  return Schema.decodeUnknownSync(RuntimeCommandCatalogResultSchema)(snapshot).builtInCommands
}

describe("built-in command availability", () => {
  test("only Persistent can execute on the transcript in view", async () => {
    const commands = await publishedBuiltIns(composeModules(repoModules, { disabledModuleIds: [] }))
    expect(commands.filter(({ opens, target }) => opens === undefined && target?.kind === "transcript-in-view").map(({ id }) => id)).toEqual(["persistent"])
  })

  test("publishes each client command and alias once, even without optional modules", async () => {
    for (const modules of [composeRealmModuleSnapshot({ moduleIds: [] }), composeModules(repoModules, { disabledModuleIds: [] })]) {
      const commands = await publishedBuiltIns(modules)
      for (const [surface, ...tokens] of [
        ["theme", "theme"], ["font", "font"], ["clear", "clear", "reset"], ["restart", "restart"],
        ["exit", "exit", "quit"], ["keyboard-shortcuts", "shortcuts", "hotkeys", "keybindings"],
      ]) {
        for (const token of tokens) {
          const matches = commands.filter(command => command.id === token || command.aliases.includes(token))
          expect(matches.map(command => command.opens), token).toEqual([surface])
        }
      }
    }
  })

  test("Available models opens the account catalog exactly once without a bare menu position", async () => {
    for (const modules of [composeRealmModuleSnapshot({ moduleIds: [] }), composeModules(repoModules, { disabledModuleIds: [] })]) {
      const commands = await publishedBuiltIns(modules)
      const available = commands.filter((command) => command.opens === "provider-models")
      expect(available).toHaveLength(1)
      expect(available[0]).toMatchObject({ id: "available", title: "Available models" })
      expect(available[0]?.menu).toBeUndefined()
    }
  })

  test("publishes exactly one always-available fork command independent of optional modules", async () => {
    for (const moduleIds of [[], ["skills", "learning"]] satisfies readonly ModuleId[][]) {
      const forks = (await publishedBuiltIns(composeRealmModuleSnapshot({ moduleIds }))).filter((command) => command.id === "fork")
      expect(forks).toEqual([{
        id: "fork",
        title: "Fork conversation",
        description: "Fork the active conversation into a new chat",
        aliases: [],
      }])
    }
  })

  const backgroundManagement = async (capabilities: readonly ModuleId[]) =>
    (await publishedBuiltIns(composeRealmModuleSnapshot({ moduleIds: capabilities }))).some((command) => command.id === "bg")

  test("background management survives while any producer of background work is enabled", async () => {
    expect(await backgroundManagement(["workflows", "skills"])).toBe(true)
    expect(await backgroundManagement(["subagents"])).toBe(true)
    expect(await backgroundManagement(["background-commands"])).toBe(true)
  })

  test("the experiment command is published only while the experiments module is enabled", async () => {
    const experiment = async (moduleIds: readonly ModuleId[]) =>
      (await publishedBuiltIns(composeRealmModuleSnapshot({ moduleIds }))).find((command) => command.id === "experiment")

    expect(await experiment(["experiments"])).toEqual({
      id: "experiment",
      title: "Experiment",
      description: "Run an experiment loop: design <goal>, start, off, clear, finalize, override, or dashboard",
      aliases: [],
    })
    expect(await experiment(["skills", "learning"])).toBeUndefined()
    expect(await experiment([])).toBeUndefined()
  })

  test("a source run publishes /bug-report-triage as the development module's built-in", async () => {
    const builtIns = await publishedBuiltIns(composeModules(repoModules, { disabledModuleIds: [] }))
    expect(builtIns.map((command) => command.id)).toContain("bug-report-triage")
  })

  test("background management is unavailable when no producer is enabled", async () => {
    expect(await backgroundManagement(["skills", "learning"])).toBe(false)
    expect(await backgroundManagement([])).toBe(false)
  })
})
