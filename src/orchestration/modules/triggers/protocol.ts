import { triggersProtocol } from "../../../protocol/modules/triggers.js"
import { workspaceDomainCursor } from "../../../protocol/runtime/runtime-ui-protocol-types.js"
import type { ModuleProtocolRuntime, ModuleProtocolServices } from "../../app-service/module-protocol-host.js"
import { triggerRow, watchChange } from "./facts.js"
import { triggerService } from "./service.js"

export function createTriggerProtocol(services: ModuleProtocolServices): ModuleProtocolRuntime<typeof triggersProtocol> {
  const cursor = workspaceDomainCursor("triggers")
  const current = () => services.enabled() ? services.modules.get(triggerService) : undefined
  const dispose = services.onStored((events) => {
    for (const event of events) {
      const change = watchChange(event)
      if (!change) continue
      const { id, watch } = change
      services.publish({ cursor, payload: { kind: "triggers.changed", id, row: watch ? triggerRow(id, watch) : null } })
    }
  })
  return {
    serve: {
      async triggerSnapshot() {
        const snapshotPosition = services.snapshotPosition({ kind: "cursor", cursor })
        return { snapshotPosition, triggers: await current()?.list() ?? [] }
      },
    },
    mutate: {
      async "triggers.control"(mutation) {
        const service = current()
        if (!service) return { ok: false, error: "Watches are off." }
        try {
          await service.control(mutation)
          return { ok: true }
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : "Could not update the watch." }
        }
      },
    },
    dispose,
  }
}
