import { afterEach, describe, expect, it } from "bun:test"
import { parseSchema, safeParse } from "../../../helpers/schema-assertions.js"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store.js"
import { asAsyncEventReadSurface, type LocalSqliteEventStore } from "../../../../src/infra/substrate/store/event-store-types.js"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths.js"
import { createSessionMetadataProjection, sessionMetadataStateOf } from "../../../../src/orchestration/session/metadata/session-metadata-projection.js"
import { buildSessionRolesSnapshottedFact } from "../../../../src/orchestration/session/metadata/session-metadata-facts.js"
import { SessionSchema, type RoleAssignments, type Session } from "../../../../src/orchestration/session/metadata/schemas.js"
import { RoleSettingEntrySchema } from "../../../../src/infra/providers/role-settings.js"
import { cleanupTmpRoot, makeTmpDir, minimalSession } from "./_session-manager-fixtures.js"
import { makeMetadataStore } from "./_session-metadata-test-helpers.js"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

const ownedStores: LocalSqliteEventStore[] = []
const T1 = "2026-03-20T10:00:00.000Z"
const T2 = "2026-03-20T10:01:00.000Z"
const T3 = "2026-03-20T10:02:00.000Z"
const chat = { model: "gpt-6.1-sol", effort: "medium", providerOptions: { openai: { text_verbosity: "low" } } } as const
const worker = { model: "claude-opus-5.5", effort: "high" }
const changed = { model: "gpt-6-astra", effort: "high" }
const settings: RoleAssignments = { chat, "workflow-agent": worker }

afterEach(() => {
  for (const store of ownedStores.splice(0)) store.close()
  cleanupTmpRoot()
})

function openStore(root = makeTmpDir()): LocalSqliteEventStore {
  const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(root)))
  ownedStores.push(store)
  return store
}

function append(store: LocalSqliteEventStore, id: string, type: string, payload: { [key: string]: unknown }, version: number): void {
  store.append({ aggregateId: `session:${id}`, type, version, timestamp: Date.now(), actor: "flywheel", sessionId: id, payload })
}

function created(store: LocalSqliteEventStore, id: string, session: Session = minimalSession({ lastUpdated: T1 })): void {
  append(store, id, "session.created", session, 6)
}

describe("authored session settings", () => {
  it("accepts model-only and effort-only settings but rejects malformed current fields", () => {
    expect(parseSchema(RoleSettingEntrySchema, { effort: "high" })).toEqual({ effort: "high" })
    expect(parseSchema(RoleSettingEntrySchema, { model: "mid" })).toEqual({ model: "mid" })
    for (const invalid of [{ model: "" }, { effort: "" }, { provider: "old" }, { extra: true }, { providerOptions: { google: { temperature: 3 } } }]) {
      expect(safeParse(RoleSettingEntrySchema, invalid).success).toBe(false)
    }
    const parsed = parseSchema(SessionSchema, { ...minimalSession(), roleAssignments: { defaults: {}, overrides: settings } })
    expect(parsed.roleAssignments?.overrides.chat).toEqual(chat)
  })

  it("keeps only authored fields from a current snapshot", async () => {
    const store = openStore()
    created(store, "authored")
    const roles = { defaults: { "brief.build.at.worker.effort": { effort: "high" } }, overrides: { chat: { model: "saved-model" } } }
    append(store, "authored", "session.roles.snapshotted", { roles, lastUpdated: T2 }, 4)
    expect(sessionMetadataStateOf(await createSessionMetadataProjection(asAsyncEventReadSurface(store)).replay(), "authored").sessions.authored?.roleAssignments).toEqual(roles)
  })

  it("canonicalizes a model spelling without repair facts", async () => {
    const store = openStore()
    created(store, "normalized")
    append(store, "normalized", "session.roles.snapshotted", { roles: { defaults: {}, overrides: { "brief.build": { model: "claude-opus-5-5", effort: "high" } } }, lastUpdated: T2 }, 4)
    expect(sessionMetadataStateOf(await createSessionMetadataProjection(asAsyncEventReadSurface(store)).replay(), "normalized").sessions.normalized?.roleAssignments?.overrides["brief.build"]?.model).toBe("claude-opus-5.5")
    expect(store.countByAggregate("session:normalized")).toBe(2)
  })
})

describe("session settings publication", () => {
  it("refuses invalid current settings before writing", async () => {
    const root = makeTmpDir()
    const store = openStore(root)
    const metadata = makeMetadataStore(root, store)
    await expect(metadata.create(minimalSession(), "invalid", { chat: { model: "", effort: "high" } })).rejects.toThrow()
    expect(store.countByAggregate("session:invalid")).toBe(0)
  })

  it("captures once across stores and does not capture a missing session", async () => {
    const root = makeTmpDir()
    const first = makeMetadataStore(root, openStore(root))
    const second = makeMetadataStore(root, openStore(root))
    await first.create(minimalSession(), "capture")
    const outcomes = await Promise.all([first.captureRolesIfAbsent("capture", settings), second.captureRolesIfAbsent("capture", settings)])
    expect(outcomes.filter(Boolean)).toHaveLength(1)
    expect(await first.captureRolesIfAbsent("missing", settings)).toBe(false)
    expect((await second.readOrThrow("capture")).roleAssignments).toEqual({ defaults: {}, overrides: settings })
  })

  it("publishes the initial settings with the session and replays edits after restart", async () => {
    const root = makeTmpDir()
    const store = openStore(root)
    const metadata = makeMetadataStore(root, store)
    await metadata.create(minimalSession(), "mutate", settings)
    expect((await metadata.readOrThrow("mutate")).roleAssignments).toEqual({ defaults: {}, overrides: settings })
    expect(store.read({ aggregateId: "session:mutate" }).map(({ type, version }) => [type, version])).toEqual([["session.created", 6], ["session.roles.snapshotted", 4]])
    await metadata.updateRoleAssignment("mutate", "chat", changed)
    await metadata.removeRoleAssignment("mutate", "workflow-agent")
    expect((await metadata.readOrThrow("mutate")).roleAssignments).toEqual({ defaults: {}, overrides: { chat: changed } })
    const fixed = { "brief.build.at.worker.model": { model: "claude-opus-5-5" } }
    await metadata.replaceRoleSnapshot("mutate", fixed, { chat })
    expect((await makeMetadataStore(root, openStore(root)).readOrThrow("mutate")).roleAssignments).toEqual({ defaults: fixed, overrides: { chat } })
    expect(buildSessionRolesSnapshottedFact(fixed, T3).payload.roles).toEqual({ defaults: fixed, overrides: {} })
  })

  it("does not revive a deleted session when later settings exist", async () => {
    const store = openStore()
    created(store, "deleted")
    append(store, "deleted", "session.deleted", { lastUpdated: T2 }, 1)
    append(store, "deleted", "session.roles.updated", { roleId: "chat", assignment: changed, lastUpdated: T3 }, 4)
    const state = sessionMetadataStateOf(await createSessionMetadataProjection(asAsyncEventReadSurface(store)).replay(), "deleted")
    expect(state.sessions.deleted).toBeUndefined()
    expect(state.deleted.deleted).toBe(true)
  })
})
