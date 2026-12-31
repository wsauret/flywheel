import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { composeModules } from "../../../../src/infra/definitions/module-descriptor.js"
import { doctorReport, type ModuleHealthCheck } from "../../../../src/orchestration/app-service/definitions/commands/module-health.js"
import type { FirstPartyModule, FirstPartyModuleComposition } from "../../../../src/orchestration/module-contract/module-catalog.js"
import { createRuntimeConfigOwner } from "../../../../src/orchestration/config/runtime-config-owner.js"
import { temporaryDirectories, testDirectories } from "../../../helpers/directories.js"

const temporaryDirectory = temporaryDirectories()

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
    return doctorReport({ directories: testDirectories("/scratch"), authDirectory: () => "/scratch/auth", runOwnedCommand: undefined }, composition, { status: { kind: "valid" }, warnings: [] })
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

test("the report names what is wrong in the configuration file, and only while it is wrong", async () => {
  const configPath = join(temporaryDirectory("doctor-config-"), "flywheel.toml")
  const owner = await createRuntimeConfigOwner({ configPath, watch: false, env: {} })
  const report = async (source: string) => {
    writeFileSync(configPath, source)
    return await doctorReport({ directories: testDirectories("/scratch"), authDirectory: () => "/scratch/auth", runOwnedCommand: undefined }, composeModules([], {}), await owner.refresh())
  }
  const section = (...findings: readonly string[]) => [{ title: "Configuration", attention: true, findings: expect.arrayContaining(findings.map((finding) => expect.stringContaining(finding))), details: [] }]
  try {
    expect(await report("reduce_motoin = true\n")).toEqual(section('Unrecognized config key "reduce_motoin". The key is ignored. Recognized keys:'))
    const faulty = await report('[mcp.servers.echo]\ncommand = "echo"\nurl = "https://private.example"\n')
    expect(faulty).toEqual(section("- mcp.servers.echo: found table; expected exactly one MCP transport (command or url)"))
    expect(JSON.stringify(faulty)).not.toContain("private.example")
    // The warning above belongs to the last valid text, not to this one.
    expect(JSON.stringify(faulty)).not.toContain("reduce_motoin")
    expect(await report("[workflow]\nmax_attempts = 0\n")).toEqual(section("- workflow.max_attempts: found 0; expected number; allowed range: 1 to 1000"))
    expect(await report("show_thinking = true\nbroken = = [\n")).toEqual(section(`${configPath} at line 2`))
    expect(await report("show_thinking = true\n")).toEqual([])
  } finally {
    await owner.dispose()
  }
})
