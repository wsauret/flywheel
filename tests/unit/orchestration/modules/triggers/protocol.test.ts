import { expect, test } from "bun:test"
import type { ModuleId } from "../../../../../src/protocol/runtime/module-ids.js"
import { join } from "node:path"
import { writeFileSync } from "node:fs"
import { composeModuleServices } from "../../../../../src/infra/definitions/modules/module-service.js"
import { createTriggerProtocol } from "../../../../../src/orchestration/modules/triggers/protocol.js"
import { createTriggerService } from "../../../../../src/orchestration/modules/triggers/service.js"
import { startModulePolicy } from "../../../../../src/orchestration/config/policy/module-policy.js"
import { repoDefinitions } from "../../../../helpers/project-definitions.js"
import { continuationService, createRoot, heldRunner, subagentChildHarnesses } from "../subagents/_subagent-child-fixtures.js"

const createHarness = subagentChildHarnesses()

test("a stale selection cannot authorize a wake and enabling refreshes a paused snapshot", async () => {
  const agent = heldRunner()
  const harness = createHarness(agent.createAgent)
  const host = continuationService(harness, agent.createAgent)
  const configPath = join(harness.projectRoot, "flywheel.toml")
  const { policy, dispose } = await startModulePolicy({ configPath })
  const patches: unknown[] = []
  const ports = {
    ...host.services,
    enabled: () => policy.enabled("triggers"),
    admitModule: async (id: ModuleId, operation: string) => (await policy.admit({ operation, required: [id] })).ok,
    publish: (patch: Parameters<typeof host.services.publish>[0]) => { patches.push(patch); return undefined },
    onSelectionChanged: (listener: () => void | Promise<void>) => policy.onChange(listener),
    reportDeadline: async () => {},
    onStored: harness.store.onStored,
  }
  const service = createTriggerService(ports)
  const protocol = createTriggerProtocol({
    ...ports, modules: composeModuleServices([["triggers", service]]), manager: harness.manager,
    snapshotPosition: () => 0, definitions: repoDefinitions(), hasLiveSession: () => false,
    interruptSession: async () => false, background: async () => { throw new Error("Unexpected background read") }, backgroundQuery: async () => { throw new Error("Unexpected background query") },
  })
  const snapshot = async () => (await protocol.serve.triggerSnapshot({ type: "triggerSnapshot" })).triggers
  try {
    const { sessionId } = await createRoot(harness.manager)
    const timer = { kind: "timer", at: 0, everySeconds: null } as const
    const id = await service.register(sessionId, sessionId, timer, "Report")
    await service.control({ id, action: "pause" })
    await service.register(sessionId, sessionId, timer, "Other")
    writeFileSync(configPath, 'disabled_modules = ["triggers"]')
    expect(ports.enabled()).toBe(true)
    await service.wake()
    expect(ports.enabled()).toBe(false)
    expect(await snapshot()).toEqual([])
    patches.length = 0
    writeFileSync(configPath, "disabled_modules = []")
    await policy.refresh()
    expect(patches).toContainEqual({ cursor: { scope: "workspace", domain: "triggers" }, payload: { kind: "runtime.invalidate", reason: "rebase" } })
    expect(await snapshot()).toMatchObject([{ id, paused: true }, { status: "Scheduled" }])
  } finally {
    protocol.dispose()
    await service.dispose()
    await dispose()
    await host.close()
    await harness.close()
  }
})
