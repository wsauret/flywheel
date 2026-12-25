import { createHash } from "node:crypto"
import { existsSync, writeFileSync } from "node:fs"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"

import { resolveDefinitionCandidates } from "../../../../src/infra/definitions/definition-resolution.js"
import { acquireLock, releaseLock } from "../../../../src/infra/process/locks/ownership-file-lock.js"
import { createDefinitionOverrideBaselineOwner, readDefinitionOverrideBaselines, type AcknowledgeDefinitionOverrideBaselinesOptions } from "../../../../src/workflows/definitions/override-baselines.js"
import { deriveDefinitionStalenessReport } from "../../../../src/workflows/definitions/override-staleness.js"
import { temporaryDirectories } from "../../../helpers/directories.js"

const hash = (content: string): string => createHash("sha256").update(content).digest("hex")
const catalog = (content = "bundled") => ({ files: { "agents/reviewer.md": { content, overlayTarget: "agents/reviewer.md", sourceHash: hash(content), baseDefaultHash: hash(content) } } })

/** The baselines an owner holds once it has observed every override at its creation. */
async function acknowledged(options: AcknowledgeDefinitionOverrideBaselinesOptions) {
  return (await createDefinitionOverrideBaselineOwner(options)).records()
}

function resolution(path: string) {
  return resolveDefinitionCandidates("persona", "reviewer", "agents/reviewer.md", [
    { kind: "valid", source: { path, layer: "user", identity: hash("override") }, value: "override" },
    { kind: "valid", source: { path: "/bundle/agents/reviewer.md", layer: "bundled", identity: hash("bundled") }, value: "bundled" },
  ])
}

describe("definition override baselines", () => {
  const temporaryDirectory = temporaryDirectories()

  test("observes empty and acknowledged overrides without mutation ownership or snapshot repair", async () => {
    const userDataRoot = temporaryDirectory("flywheel-baselines-")
    const manifestPath = join(userDataRoot, "definition-override-baselines.json")
    await mkdir(`${manifestPath}.lock`)

    expect(await acknowledged({ userDataRoot, resolutions: [], catalog: catalog() })).toEqual({})
    expect(existsSync(manifestPath)).toBe(false)

    const overridePath = join(userDataRoot, "agents", "reviewer.md")
    const retiredPath = join(userDataRoot, "workflows", "debug.yaml")
    const records = {
      [overridePath]: { acknowledged_default_hash: hash("older") },
      [retiredPath]: { acknowledged_default_hash: hash("retired workflow") },
    }
    const manifest = JSON.stringify({ version: 1, records })
    await writeFile(manifestPath, manifest)
    const resolutions = [resolution(overridePath)]
    expect(await acknowledged({ userDataRoot, resolutions, catalog: catalog() })).toEqual(records)
    expect(await readFile(manifestPath, "utf8")).toBe(manifest)
    expect(existsSync(`${overridePath}.base`)).toBe(false)
    expect(readDefinitionOverrideBaselines(userDataRoot)).toEqual({ kind: "readable", records })
    expect(deriveDefinitionStalenessReport(resolutions, catalog(), records).overrides.map(({ path }) => path)).toEqual([overridePath])
  })

  test("records the first snapshot and detects when the bundled definition changes", async () => {
    const userDataRoot = temporaryDirectory("flywheel-baselines-")
    const overridePath = join(userDataRoot, "agents", "reviewer.md")
    const retiredPath = join(userDataRoot, "workflows", "debug.yaml")
    const retainedRecords = { [retiredPath]: { acknowledged_default_hash: hash("retired workflow") } }
    await writeFile(join(userDataRoot, "definition-override-baselines.json"), JSON.stringify({ version: 1, records: retainedRecords }))
    await mkdir(join(userDataRoot, "agents"), { recursive: true })
    await writeFile(overridePath, "override")

    const resolutions = [resolution(overridePath)]
    const records = await acknowledged({ userDataRoot, resolutions, catalog: catalog() })

    expect(records[overridePath]).toEqual({ acknowledged_default_hash: hash("bundled") })
    expect(await readFile(`${overridePath}.base`, "utf8")).toBe("bundled")
    expect(JSON.parse(await readFile(join(userDataRoot, "definition-override-baselines.json"), "utf8"))).toEqual({
      version: 1,
      records: { ...retainedRecords, [overridePath]: { acknowledged_default_hash: hash("bundled") } },
    })
    const statuses = (bundled: string) => deriveDefinitionStalenessReport(resolutions, catalog(bundled), records).overrides.map(({ status }) => status)

    expect(statuses("bundled")).toEqual(["current"])
    expect(statuses("bundled, changed upstream")).toEqual(["upstream-changed"])
  })

  test("uses an existing snapshot identity for the first baseline", async () => {
    const userDataRoot = temporaryDirectory("flywheel-baselines-")
    const overridePath = join(userDataRoot, "agents", "reviewer.md")
    await mkdir(join(userDataRoot, "agents"), { recursive: true })
    await writeFile(`${overridePath}.base`, "older")

    const records = await acknowledged({ userDataRoot, resolutions: [resolution(overridePath)], catalog: catalog() })

    expect(records[overridePath]).toEqual({ acknowledged_default_hash: hash("older") })
  })

  test("rereads concurrent acknowledgments after acquiring mutation ownership", async () => {
    const userDataRoot = temporaryDirectory("flywheel-baselines-")
    const overridePath = join(userDataRoot, "agents", "reviewer.md")
    const manifestPath = join(userDataRoot, "definition-override-baselines.json")
    const ownership = await acquireLock(`${manifestPath}.lock`)
    const observation = acknowledged({ userDataRoot, resolutions: [resolution(overridePath)], catalog: catalog() })
    const records = {
      [overridePath]: { acknowledged_default_hash: hash("older") },
      [join(userDataRoot, "other-project", "reviewer.md")]: { acknowledged_default_hash: hash("other") },
    }
    try {
      writeFileSync(manifestPath, JSON.stringify({ version: 1, records }))
    } finally {
      await releaseLock(ownership)
    }

    expect(await observation).toEqual(records)
    expect(readDefinitionOverrideBaselines(userDataRoot)).toEqual({ kind: "readable", records })
    expect(existsSync(`${overridePath}.base`)).toBe(false)
  })

  test.each([
    ["bytes that are not JSON", "{\"version\": 1, \"records\": {"],
    ["an unknown manifest shape", JSON.stringify({ version: 1, records: {}, extra: true })],
    ["an invalid record", JSON.stringify({ version: 1, records: { "/elsewhere/reviewer.md": { acknowledged_default_hash: "short" } } })],
  ])("moves an unreadable manifest with %s aside and rebuilds it from the snapshots", async (_manifest, bytes) => {
    const userDataRoot = temporaryDirectory("flywheel-baselines-")
    const overridePath = join(userDataRoot, "agents", "reviewer.md")
    const manifestPath = join(userDataRoot, "definition-override-baselines.json")
    await mkdir(join(userDataRoot, "agents"), { recursive: true })
    await writeFile(`${overridePath}.base`, "older")
    await writeFile(manifestPath, bytes)

    const records = await acknowledged({ userDataRoot, resolutions: [resolution(overridePath)], catalog: catalog() })

    expect(records).toEqual({ [overridePath]: { acknowledged_default_hash: hash("older") } })
    expect(readDefinitionOverrideBaselines(userDataRoot)).toEqual({ kind: "readable", records })
    const aside = (await readdir(userDataRoot)).filter((name) => name.startsWith("definition-override-baselines.json.unreadable-"))
    expect(aside).toHaveLength(1)
    expect(await readFile(join(userDataRoot, aside[0] ?? ""), "utf8")).toBe(bytes)
  })

  test("reports a usable override once for each path, also after a restart, a removal, or a rebuilt manifest", async () => {
    const userDataRoot = temporaryDirectory("flywheel-baselines-")
    await mkdir(join(userDataRoot, "agents"), { recursive: true })
    const first = join(userDataRoot, "agents", "reviewer.md")
    const second = join(userDataRoot, "agents", "other.md")
    const unusable = join(userDataRoot, "agents", "unusable.md")
    const seen: string[] = []
    const open = (resolutions: AcknowledgeDefinitionOverrideBaselinesOptions["resolutions"]) =>
      createDefinitionOverrideBaselineOwner({ userDataRoot, resolutions, catalog: catalog(), onFirstSeen: ({ family, id, path }) => { seen.push(`${family} ${id} ${path}`) } })

    const owner = await open([resolution(first)])
    expect(seen).toEqual([`persona reviewer ${first}`])
    await owner.observe([])
    await owner.observe([resolution(first)])
    await open([resolution(first)])
    await writeFile(join(userDataRoot, "definition-override-baselines.json"), "not json")
    await open([resolution(first)])
    await open([resolveDefinitionCandidates("persona", "reviewer", "agents/reviewer.md", [{ kind: "rejected", source: { path: unusable, layer: "user" }, reason: "unreadable" }])])
    expect(seen).toHaveLength(1)
    await owner.observe([resolution(second)])
    expect(seen).toEqual([`persona reviewer ${first}`, `persona reviewer ${second}`])
  })

  test("repairs an unreadable manifest even when no override needs a baseline", async () => {
    const userDataRoot = temporaryDirectory("flywheel-baselines-")
    await writeFile(join(userDataRoot, "definition-override-baselines.json"), "not json")

    expect(await acknowledged({ userDataRoot, resolutions: [], catalog: catalog() })).toEqual({})
    expect(readDefinitionOverrideBaselines(userDataRoot)).toEqual({ kind: "readable", records: {} })
  })
})
