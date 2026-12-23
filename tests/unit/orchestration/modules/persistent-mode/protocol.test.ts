import { expect, test } from "bun:test"
import { asAsyncEventReadSurface } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createRuntimeUiPatchSequencer } from "../../../../../src/orchestration/app-service/projections/runtime-ui-patch-sequencer.js"
import { createPersistentProtocol } from "../../../../../src/orchestration/modules/persistent-mode/protocol.js"
import { MODULE_DOMAIN_BINDINGS } from "../../../../../src/protocol/client/modules/module-domain.js"
import type { RuntimeUiPatch } from "../../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import { runtimeQuery } from "../../../../helpers/runtime-dispatch.js"

test("Persistent snapshots leave concurrent commits visible on the changed chat's cursor", async () => {
  const store = createSqliteEventStore(":memory:")
  const sequencer = createRuntimeUiPatchSequencer()
  const patches: RuntimeUiPatch[] = []
  const pending = Promise.withResolvers<{ kind: "chat" }>()
  const protocol = createPersistentProtocol({
    sessionStore: { get: (id) => {
      if (id === "child") return { kind: "subagent" }
      if (id === "second") return { kind: "chat" }
      return undefined
    } },
    manager: { read: async (id) => {
      if (id === "first") return pending.promise
      if (id === "step") return { kind: "workflow-agent" }
      if (id === "workflow") return { kind: "workflow" }
      return null
    } },
    projectionReader: asAsyncEventReadSurface(store),
    onStored: store.onStored,
    snapshotPosition: sequencer.snapshotPosition,
    publish(input) {
      const patch = sequencer.publish(input)
      patches.push(patch)
      return patch
    },
  })
  const binding = MODULE_DOMAIN_BINDINGS["persistent-mode"]
  const client = { query: runtimeQuery(protocol.serve) }
  const change = (mode: string, sessionId = "first") => store.append({
    sessionId, aggregateId: `session:${sessionId}`, timestamp: 1, actor: "flywheel",
    type: "persistent.mode.changed", version: 1, payload: { mode },
  })
  try {
    expect((await binding.read(client, "missing")).view).toBeNull()
    expect((await binding.read(client, "workflow")).view).toBeNull()
    expect((await binding.read(client, "second")).view).toBe("auto")
    const snapshot = binding.read(client, "first")
    change("on")
    pending.resolve({ kind: "chat" })
    expect(await snapshot).toEqual({ snapshotPosition: 0, view: "on" })
    expect(patches).toEqual([{
      cursor: { scope: "session", domain: "persistent-mode", sessionId: "first" },
      position: 1, prevPosition: 0, payload: { kind: "persistent.changed", mode: "on" },
    }])
    const payload = patches[0]?.payload
    if (payload === undefined || !binding.isPayload(payload)) throw new Error("The client rejected the published choice")
    expect(binding.payloadView(payload, "off")).toBe("on")
    expect((await binding.read(client, "child")).view).toBe("auto")
    change("off", "step")
    expect((await binding.read(client, "step")).view).toBe("off")
    expect(await binding.read(client, "second")).toEqual({ snapshotPosition: 0, view: "auto" })
    protocol.dispose()
    change("off")
    expect(patches).toHaveLength(2)
  } finally {
    protocol.dispose()
    store.close()
  }
})
