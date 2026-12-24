import { afterEach, describe, expect, it, spyOn } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { Log } from "../../../../../src/infra/diagnostics/log"
import { canonicalPathWithMissingTail } from "../../../../../src/infra/platform/files/canonical-path"
import { asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types"
import { accountEventStoreDbFile, resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store"
import { createAccountProjectRegistry, type AccountProjectRegistry } from "../../../../../src/orchestration/app-service/account/account-project-registry"

const registries: AccountProjectRegistry[] = []
const roots: string[] = []

afterEach(async () => {
  await Promise.all(registries.splice(0).map((item) => item.dispose()))
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "flywheel-account-projects-"))
  roots.push(root)
  const userDataRoot = join(root, "account")
  const firstProject = join(root, "first")
  const secondProject = join(root, "second")
  mkdirSync(firstProject)
  mkdirSync(secondProject)
  return { userDataRoot, firstProject, secondProject }
}

function registry(userDataRoot: string, now?: () => number) {
  const value = createAccountProjectRegistry({ userDataRoot, now })
  registries.push(value)
  return value
}

describe("account project registry", () => {
  it("updates one canonical project in place and permanently forgets only the missing root", async () => {
    const { userDataRoot, firstProject, secondProject } = fixture()
    let timestamp = 10
    const projects = registry(userDataRoot, () => timestamp)

    expect(existsSync(accountEventStoreDbFile(userDataRoot))).toBeTrue()
    const first = await projects.record({ projectRoot: `${firstProject}/.`, label: "First" })
    timestamp = 20
    const updated = await projects.record({ projectRoot: firstProject, label: "Renamed" })
    const second = await projects.record({ projectRoot: secondProject, label: "Second" })

    expect(updated).toEqual({ id: first.id, projectRoot: canonicalPathWithMissingTail(firstProject), label: "Renamed", lastAttachedAt: 20 })
    expect(first.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(second.id).not.toBe(first.id)
    expect(await projects.list()).toEqual([updated, second])
    expect(existsSync(resolveEventStoreDbFile(firstProject))).toBeFalse()

    rmSync(secondProject, { recursive: true })
    expect(await projects.list()).toEqual([updated])
    // A directory recreated at that path stays forgotten until the next attach.
    mkdirSync(secondProject)
    expect(await registry(userDataRoot).list()).toEqual([updated])
  })

  it("replays concurrent record and forget commits and notifies watchers without losing other rows", async () => {
    const { userDataRoot, firstProject, secondProject } = fixture()
    const first = registry(userDataRoot, () => 10)
    const second = registry(userDataRoot, () => 20)
    await first.record({ projectRoot: firstProject, label: "First" })
    await first.record({ projectRoot: secondProject, label: "Second" })
    const observed: string[][] = []
    const unwatch = first.watch((rows) => observed.push(rows.map((row) => row.label)))

    await Promise.all([
      second.record({ projectRoot: secondProject, label: "Second updated" }),
      first.forget(firstProject),
    ])

    const canonicalSecond = canonicalPathWithMissingTail(secondProject)
    expect(await first.list()).toEqual([expect.objectContaining({ projectRoot: canonicalSecond, label: "Second updated" })])
    expect(await second.list()).toEqual([expect.objectContaining({ projectRoot: canonicalSecond, label: "Second updated" })])
    expect(observed.at(-1)).toEqual(["Second updated"])
    unwatch()
  })

  it("an open keeps the last use of a known project, and an attach moves it at most once a minute", async () => {
    const { userDataRoot, firstProject, secondProject } = fixture()
    let timestamp = 1_000
    const projects = registry(userDataRoot, () => timestamp)
    const lastUses = async () => (await projects.list()).map(({ label, lastAttachedAt }) => [label, lastAttachedAt])

    await projects.register(firstProject)
    expect(await lastUses()).toEqual([["first", 1_000]])
    timestamp += 3_600_000
    await projects.register(firstProject)
    expect(await lastUses()).toEqual([["first", 1_000]])

    await projects.recordUse(firstProject)
    timestamp += 59_999
    await projects.recordUse(firstProject)
    expect(await lastUses()).toEqual([["first", 3_601_000]])
    timestamp += 1
    await projects.recordUse(firstProject)
    expect(await lastUses()).toEqual([["first", 3_661_000]])

    // Only an open makes a project known, also one that was forgotten while it is open.
    await projects.recordUse(secondProject)
    await projects.forget(firstProject)
    await projects.recordUse(firstProject)
    expect(await lastUses()).toEqual([])
    await projects.register(firstProject)
    expect(await lastUses()).toEqual([["first", 3_661_000]])
  })

  it("rejects malformed owned facts during strict replay", async () => {
    const { userDataRoot, firstProject } = fixture()
    const store = createSqliteEventStore(accountEventStoreDbFile(userDataRoot))
    await asAsyncEventWriter(store).append({
      aggregateId: "account-project-registry",
      type: "account.project.registration.updated",
      version: 1,
      timestamp: 1,
      actor: "system",
      sessionId: "account",
      payload: { projectRoot: firstProject, status: "known" },
    })
    store.close()

    await expect(registry(userDataRoot).list()).rejects.toThrow("Missing key")
  })

  it.each([
    ["unknown version", { version: 99 }],
    ["unrecognized field", { extra: true }],
    ["mismatched ID", { handoffId: "other" }],
    ["missing phone roots", { phoneAwakeRoots: undefined }],
    ["invalid timestamp", { requestedAt: "yesterday" }],
    ["invalid predecessor", { predecessorPid: 0 }],
  ] as const)("warns and preserves a handoff with %s", async (_label, change) => {
    const { userDataRoot, firstProject } = fixture()
    const accounts = registry(userDataRoot)
    const store = createSqliteEventStore(accountEventStoreDbFile(userDataRoot))
    using warn = spyOn(Log.create({ service: "account-project-registry" }), "warn")
    try {
      await store.putInFlight("serve:installed", "account.replacement_handoff", "h2", {
        version: 2, handoffId: "h2", requestedAt: 5, predecessorPid: 4242,
        projectRoots: [firstProject], phoneAwakeRoots: [], ...change,
      })
      const storedRows = store.readInFlight("serve:installed", "account.replacement_handoff")
      expect(storedRows).toHaveLength(1)

      expect(accounts.releasedHandoffs("installed")).toEqual([])
      expect(warn).toHaveBeenCalledTimes(1)
      expect(store.readInFlight("serve:installed", "account.replacement_handoff")).toEqual(storedRows)
    } finally {
      store.close()
    }
  })
})
