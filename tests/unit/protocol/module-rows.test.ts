import { describe, expect, test } from "bun:test"
import { moduleDomainReader } from "../../../src/protocol/client/modules/module-domain.js"
import { moduleRows, type ProtocolModuleDomainName, type ProtocolModuleView } from "../../../src/protocol/modules.js"
import { defineProtocolModule, type DomainReader, type ProtocolModule } from "../../../src/protocol/protocol-module.js"

type Views = { readonly [Name in ProtocolModuleDomainName]?: ProtocolModuleView<Name> | null }

/** The reader both clients build: one lookup over what they hold per domain. */
function reader(views: Views): DomainReader {
  return moduleDomainReader((domain) => views[domain.domain])
}

const GiB = 1024 * 1024 * 1024

const staleness = {
  overrides: [{ family: "skill" as const, id: "ship", layer: "user" as const, path: "/home/me/.flywheel/skills/ship/SKILL.md", status: "upstream-changed" as const, snapshotAvailable: true }],
  diagnostics: [{ path: "/repo/.flywheel/workflows/broken.yaml", layer: "project" as const, message: "unreadable" }],
  reviewCount: 1,
}

describe("module rows", () => {
  test("the papercuts module nudges the intro card only from the threshold and hides an empty status row", () => {
    expect(moduleRows("intro", reader({ papercuts: { undisposedCount: 9 } }))).toEqual([])
    expect(moduleRows("intro", reader({ papercuts: { undisposedCount: 10 } }))).toEqual([
      { id: "papercuts", label: "papercuts", value: "10 logged", action: { kind: "command", id: "papercuts" } },
    ])
    expect(moduleRows("status", reader({ papercuts: { undisposedCount: 0 } }))).toEqual([])
    const waiting = moduleRows("status", reader({ papercuts: { undisposedCount: 3 } }))
    expect(waiting).toHaveLength(1)
    expect(waiting[0]).toMatchObject({ label: "Papercuts", value: "3 waiting", action: { kind: "command", id: "papercuts" } })
    expect(waiting[0]?.hint).toContain("Small annoyances")
  })

  test("the notifications module names the command that reviews an unresolved notification", () => {
    const episode = { id: "episode", sourceId: "source", title: "Title", message: "Message", severity: "warning" as const, createdAt: 0, expiresAt: Number.MAX_SAFE_INTEGER }
    expect(moduleRows("intro", reader({ project_notifications: [episode] }))).toEqual([
      { id: "project-notifications", label: "attention", value: "1 notification", hint: "to review", action: { kind: "command", id: "notifications" } },
    ])
    expect(moduleRows("intro", reader({ project_notifications: [{ ...episode, resolvedAt: 1 }] }))).toEqual([])
  })

  test("the storage module nudges the intro card only above 1 GiB reclaimable and always reports on the status surface", () => {
    const usage = (reclaimableBytes: number) => ({ usage: { storeBytes: 40 * GiB, reclaimableBytes }, lastReclaim: null })
    expect(moduleRows("intro", reader({ reclaim_storage: usage(GiB) }))).toEqual([])
    expect(moduleRows("intro", reader({ reclaim_storage: usage(GiB + 1) }))).toEqual([
      { id: "reclaim-storage", label: "storage", value: "1.0 GiB reclaimable", hint: "Pick this to reclaim space.", action: { kind: "surface", id: "reclaim-storage" } },
    ])
    expect(moduleRows("intro", reader({ reclaim_storage: { usage: null, lastReclaim: null } }))).toEqual([])
    expect(moduleRows("status", reader({ reclaim_storage: { usage: null, lastReclaim: null } }))).toEqual([
      { id: "reclaim-storage", label: "Storage", value: "measuring", action: { kind: "surface", id: "reclaim-storage" } },
    ])
    expect(moduleRows("status", reader({ reclaim_storage: usage(512 * 1024 * 1024) }))).toEqual([
      { id: "reclaim-storage", label: "Storage", value: "40.0 GiB, 512.0 MiB can be freed", action: { kind: "surface", id: "reclaim-storage" } },
    ])
    expect(moduleRows("status", reader({ reclaim_storage: usage(0) }))).toEqual([
      { id: "reclaim-storage", label: "Storage", value: "40.0 GiB", action: { kind: "surface", id: "reclaim-storage" } },
    ])
    const after = moduleRows("status", reader({ reclaim_storage: { usage: { storeBytes: 2 * GiB, reclaimableBytes: 0 }, lastReclaim: { outcome: { kind: "reclaimed", beforeBytes: 40 * GiB, afterBytes: 2 * GiB, rowsDeleted: 9 }, at: 1 } } }))
    expect(after[0]?.value).toBe("2.0 GiB")
    expect(after[0]?.hint).toBeUndefined()
    const refused = moduleRows("status", reader({ reclaim_storage: { usage: { storeBytes: 2 * GiB, reclaimableBytes: 0 }, lastReclaim: { outcome: { kind: "refused", reason: "disk-space", message: "Reclaim storage needs 4.0 GiB free on the disk that holds /data, and 1.0 GiB is free." }, at: 1 } } }))
    expect(refused).toEqual(after)
  })

  test("the definition-overrides module reports what waits for review and spells every problem out in the status hint", () => {
    expect(moduleRows("intro", reader({ definitionStaleness: { overrides: [], diagnostics: [], reviewCount: 0 } }))).toEqual([])
    expect(moduleRows("intro", reader({ definitionStaleness: staleness }))).toEqual([
      { id: "definition-overrides", label: "overrides", value: "1 with upstream updates", hint: "ask to review them" },
    ])
    expect(moduleRows("status", reader({ definitionStaleness: { overrides: [], diagnostics: [], reviewCount: 0 } }))).toEqual([])
    const status = moduleRows("status", reader({ definitionStaleness: staleness }))
    expect(status).toHaveLength(1)
    expect(status[0]).toMatchObject({ label: "Definitions", value: "1 overridden, 1 to review, 1 problem", tone: "warning" })
    expect(status[0]?.hint).toBe("/repo/.flywheel/workflows/broken.yaml (project): unreadable\nskill ship overridden by the user copy at /home/me/.flywheel/skills/ship/SKILL.md")
  })

  test("the status row says which agents a system prompt file reaches", () => {
    const file = (id: string) => ({ family: "system-prompt" as const, id, layer: "user" as const, path: `/home/me/.flywheel/${id}.md`, status: "current" as const, snapshotAvailable: true })
    const [row] = moduleRows("status", reader({ definitionStaleness: { overrides: [file("system-prompt"), file("engineering-doctrine")], diagnostics: [], reviewCount: 0 } }))
    expect(row).toMatchObject({ value: "2 overridden" })
    expect(row?.hint).toBe("/home/me/.flywheel/system-prompt.md replaces the opening text of subagents, workflow agents, and unattended runs. A session with a person does not use it.\nsystem-prompt engineering-doctrine overridden by the user copy at /home/me/.flywheel/engineering-doctrine.md")
  })

  test("a view that has not landed contributes no row, and rows follow registry order", () => {
    expect(moduleRows("status", reader({}))).toEqual([])
    const rows = moduleRows("status", reader({ papercuts: { undisposedCount: 1 }, definitionStaleness: staleness }))
    expect(rows.map((row) => row.id)).toEqual(["definition-overrides", "papercuts"])
  })

  test("moduleRows() and moduleRows(fixture) return the rows of their lists", () => {
    const synthetic = defineProtocolModule({
      id: "development",
      domains: [],
      rows: { intro: () => [{ id: "bench", label: "bench", value: "3 runs", action: { kind: "surface", id: "bench-board" } }] },
    })
    const modules: readonly ProtocolModule[] = [synthetic]
    const views = reader({ papercuts: { undisposedCount: 10 } })
    expect(moduleRows("intro", views, undefined, modules)).toEqual([{ id: "bench", label: "bench", value: "3 runs", action: { kind: "surface", id: "bench-board" } }])
    expect(moduleRows("intro", views).map((row) => row.id)).toEqual(["papercuts"])
    expect(moduleRows("status", views, undefined, modules)).toEqual([])
    expect(moduleRows("intro", views, [], modules)).toEqual([])
    expect(moduleRows("intro", views, ["development"], modules)).toHaveLength(1)
  })
})
