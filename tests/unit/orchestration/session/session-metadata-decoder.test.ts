import { describe, expect, test } from "bun:test"
import { resolve } from "node:path"

/** Directory authorities are canonical for the running platform: a POSIX
 *  literal resolves onto the current drive on Windows and is not canonical. */
const WORKSPACE = resolve("/workspace")
import { decodeSessionMetadataFactForReplay, parseSessionMetadataFact, type SessionMetadataFact } from "../../../../src/orchestration/session/metadata/session-metadata-facts.js"

const now = "2026-01-01T00:00:00.000Z"
const facts: readonly SessionMetadataFact[] = [
  { type: "session.created", version: 6, actor: "flywheel", payload: { kind: "chat", command: "chat", conversationId: "conversation", label: "Chat", name: "Chat", lastUpdated: now, lifecycleState: "inactive", executionCwd: WORKSPACE, createdAt: now, repo: "repo", branch: "main" } },
  { type: "session.label.updated", version: 1, actor: "flywheel", payload: { label: "Label", shortLabel: "Short", name: "Name", lastUpdated: now } },
  { type: "session.lifecycle.changed", version: 1, actor: "flywheel", payload: { lifecycleState: "active", activatedAt: now, lastUpdated: now } },
  { type: "session.chat_metadata.updated", version: 1, actor: "flywheel", payload: { providerConversationId: "provider", lastUpdated: now } },
  { type: "session.roles.snapshotted", version: 4, actor: "flywheel", payload: { roles: { defaults: {}, overrides: { implementer: { model: "model", effort: "high" } } }, lastUpdated: now } },
  { type: "session.roles.updated", version: 4, actor: "flywheel", payload: { roleId: "implementer", assignment: { model: "model", effort: "high" }, lastUpdated: now } },
  { type: "session.roles.removed", version: 1, actor: "flywheel", payload: { roleId: "implementer", lastUpdated: now } },
  { type: "session.child.linked", version: 1, actor: "flywheel", payload: { childSessionId: "child", lastUpdated: now } },
  { type: "session.child.unlinked", version: 1, actor: "flywheel", payload: { childSessionId: "child", lastUpdated: now } },
  { type: "session.deleted", version: 1, actor: "flywheel", payload: { lastUpdated: now } },
  { type: "session.auth.profile.selected", version: 1, actor: "flywheel", payload: { authProfileId: "default" } },
]

describe("session metadata replay decoder", () => {
  test("is strictly equivalent for every current descriptor", () => {
    for (const fact of facts) expect(decodeSessionMetadataFactForReplay(fact)).toEqual(parseSessionMetadataFact(fact))
  })

  test("tolerates excess properties for every tolerant descriptor", () => {
    for (const fact of facts.filter((candidate) => candidate.type !== "session.auth.profile.selected")) {
      const decorated = { ...fact, retiredEnvelopeField: true, payload: { ...fact.payload, retiredPayloadField: true } }
      expect(decodeSessionMetadataFactForReplay(decorated)).toEqual(fact)
    }
  })

  test("rejects excess properties on the current auth profile fact", () => {
    const fact = facts.find((candidate) => candidate.type === "session.auth.profile.selected")
    if (!fact) throw new Error("missing auth profile fact fixture")
    expect(decodeSessionMetadataFactForReplay({ ...fact, payload: { ...fact.payload, retiredPayloadField: true } })).toBeUndefined()
  })

  test("a decoration no registered version reads is undefined rather than repaired", () => {
    expect(decodeSessionMetadataFactForReplay({ type: "session.label.updated", version: 1, actor: "flywheel", payload: { lastUpdated: 42 } })).toBeUndefined()
  })
})
