import { expect, test } from "bun:test"
import { composeModules } from "../../../../src/infra/definitions/module-descriptor.js"
import { doctorReport, type ModuleHealthCheck } from "../../../../src/orchestration/app-service/definitions/commands/module-health.js"
import type { FirstPartyModule, FirstPartyModuleComposition } from "../../../../src/orchestration/module-contract/module-catalog.js"
import { testDirectories } from "../../../helpers/directories.js"

const healthModule = (id: string, sections: readonly ModuleHealthCheck[]): FirstPartyModule => ({
  id, dependencies: [],
  contributions: sections.map((value) => ({ domain: "health" as const, id: value.title, value })),
})

test("the report has every enabled module's section, with problems first and publication order within each group", async () => {
  const modules = [
    healthModule("healthy", [{ title: "Library", check: async (host) => ({ attention: false, findings: [], details: [host.authDirectory()] }) }]),
    healthModule("failing", [
      { title: "Program", check: async () => ({ attention: true, findings: ["Install it."], details: [] }) },
      { title: "Broken", check: async () => { throw new Error("no answer") } },
    ]),
  ]
  const report = (disabledModuleIds: readonly string[] = []) => {
    const composition: FirstPartyModuleComposition = composeModules(modules, { disabledModuleIds })
    return doctorReport({ directories: testDirectories("/scratch"), authDirectory: () => "/scratch/auth", runOwnedCommand: undefined }, composition)
  }
  const library = { title: "Library", attention: false, findings: [], details: ["/scratch/auth"] }
  expect(await report()).toEqual([
    { title: "Broken", attention: true, findings: ["The check failed: no answer"], details: [] },
    { title: "Program", attention: true, findings: ["Install it."], details: [] },
    library,
  ])
  expect(await report(["failing"])).toEqual([library])
  expect(await report(["healthy", "failing"])).toEqual([])
})
