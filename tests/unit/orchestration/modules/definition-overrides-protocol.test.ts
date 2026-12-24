import { expect, test } from "bun:test"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { RuntimeUiPatchInput } from "../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import { createDefinitionOverridesProtocol } from "../../../../src/orchestration/modules/definition-overrides/protocol.js"
import { createDefinitionOverrideService } from "../../../../src/orchestration/app-service/definitions/definition-overrides/override-service.js"
import { loadBundledDefaultCatalog } from "../../../../src/workflows/definitions/bundled-defaults.js"
import { createProjectDefinitionRegistry } from "../../../../src/workflows/definitions/definition-registry.js"
import { createDefinitionOverrideBaselineOwner } from "../../../../src/workflows/definitions/override-baselines.js"
import { readDefinitionStalenessReport, type DefinitionOverrideOperations, type DefinitionStalenessReport } from "../../../../src/workflows/definitions/override-staleness.js"
import { temporaryDirectories, testDirectories } from "../../../helpers/directories.js"
import { fixedDefinitions } from "../../../helpers/project-definitions.js"

const temporaryDirectory = temporaryDirectories()

/** Operations whose report a test sets, with the subscription the projection
 *  publishes from and a `list` that reloads the way the service does. */
function operations(initial: DefinitionStalenessReport) {
  let report = initial
  const listeners = new Set<(report: DefinitionStalenessReport) => void>()
  const notify = () => { for (const listener of listeners) listener(report) }
  const unused = () => { throw new Error("the protocol only lists and subscribes") }
  const overrides: DefinitionOverrideOperations = {
    list: async () => { notify(); return report },
    subscribe: (listener: (report: DefinitionStalenessReport) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    available: unused, diff: unused, prepare: unused, apply: unused, refresh: unused, proposal: unused, finalizeSkillPublication: unused,
  }
  return { overrides, set: (next: DefinitionStalenessReport) => { report = next; notify() }, listeners }
}

const SNAPSHOT_POSITION = 41

/** The module's protocol runtime over `overrides`, publishing into `published`. */
function protocol(overrides: DefinitionOverrideOperations | undefined, published: RuntimeUiPatchInput[]) {
  const runtime = createDefinitionOverridesProtocol({
    definitions: { ...fixedDefinitions(), ...(overrides ? { definitionOverrides: overrides } : {}) },
    publish: (patch) => { published.push(patch); return undefined },
    snapshotPosition: () => SNAPSHOT_POSITION,
  })
  return {
    async snapshot() {
      const result = await runtime.serve.definitionStalenessSnapshot({ type: "definitionStalenessSnapshot" })
      expect(result.snapshotPosition).toBe(SNAPSHOT_POSITION)
      return result.definitionStaleness
    },
    dispose: runtime.dispose,
  }
}

function override(status: "current" | "upstream-changed", index: number, valid = true) {
  return {
    valid,
    family: "system-prompt" as const,
    id: `prompt-${index}`,
    layer: "user" as const,
    path: `/prompt-${index}.md`,
    catalogPath: "system-prompt.md",
    currentDefaultHash: "new",
    status,
    snapshotPath: `/prompt-${index}.md.base`,
    snapshotAvailable: false,
  }
}

test("publishes one view per change, counting only valid overrides and reporting rejected ones as diagnostics", async () => {
  const published: RuntimeUiPatchInput[] = []
  const ops = operations({ overrides: [], diagnostics: [] })
  const projection = protocol(ops.overrides, published)
  expect((await projection.snapshot()).reviewCount).toBe(0)
  expect(published).toHaveLength(1)
  await projection.snapshot()
  expect(published).toHaveLength(1)

  ops.set({
    overrides: [override("current", 0), override("upstream-changed", 1), override("upstream-changed", 2, false)],
    diagnostics: [{ path: "/prompt-2.md", layer: "user", message: "missing description" }],
  })
  expect(published).toHaveLength(2)
  const view = await projection.snapshot()
  expect(view.reviewCount).toBe(1)
  expect(view.overrides.map((entry) => entry.id)).toEqual(["prompt-0", "prompt-1"])
  expect(view.diagnostics).toEqual([{ path: "/prompt-2.md", layer: "user", message: "missing description" }])
  expect(published).toHaveLength(2)

  projection.dispose()
  expect(ops.listeners.size).toBe(0)
})

test("reports only the copy that runs when a project copy and a user copy override one default", async () => {
  const projectCopy = { ...override("current", 0), layer: "project" as const, path: "/repo/.flywheel/prompt-0.md" }
  const projection = protocol(operations({ overrides: [projectCopy, override("upstream-changed", 0)], diagnostics: [] }).overrides, [])
  const view = await projection.snapshot()
  expect(view.overrides.map(({ path }) => path)).toEqual(["/repo/.flywheel/prompt-0.md"])
  expect(view.reviewCount).toBe(0)
  projection.dispose()
})

test("each snapshot reads the prompt files as they are now, without a definition reload", async () => {
  const projectRoot = temporaryDirectory("override-status-project-")
  const userDataRoot = temporaryDirectory("override-status-user-")
  const definitions = createProjectDefinitionRegistry({ ...testDirectories(projectRoot), userDataRoot, bundles: [], skillRoots: [], bundledPersonaDir: temporaryDirectory("override-status-personas-") })
  const catalog = loadBundledDefaultCatalog([])
  const baselines = await createDefinitionOverrideBaselineOwner({ userDataRoot, resolutions: definitions.resolutions(), catalog })
  const service = createDefinitionOverrideService({ catalog, baselines, load: () => readDefinitionStalenessReport(definitions.resolutions(), catalog, baselines) })
  const published: RuntimeUiPatchInput[] = []
  const projection = protocol(service, published)
  const overrides = async () => (await projection.snapshot()).overrides.map(({ id, layer, path, status }) => ({ id, layer, path, status }))
  expect(await overrides()).toEqual([])

  const userFile = join(userDataRoot, "system-prompt.md")
  writeFileSync(userFile, "Mine.")
  // The person wrote it against the default that ships now, so nothing waits for review.
  expect(await overrides()).toEqual([{ id: "system-prompt", layer: "user", path: userFile, status: "current" }])
  expect(published).toHaveLength(2)

  const doctrine = join(projectRoot, ".flywheel", "engineering-doctrine.md")
  mkdirSync(join(projectRoot, ".flywheel"), { recursive: true })
  writeFileSync(doctrine, "Ours.")
  rmSync(userFile)
  expect(await overrides()).toEqual([{ id: "engineering-doctrine", layer: "project", path: doctrine, status: "current" }])
  projection.dispose()
})

test("a composition without override operations answers the empty view and publishes nothing", async () => {
  const published: RuntimeUiPatchInput[] = []
  const projection = protocol(undefined, published)
  expect(await projection.snapshot()).toEqual({ overrides: [], diagnostics: [], reviewCount: 0 })
  expect(published).toEqual([])
  projection.dispose()
})
