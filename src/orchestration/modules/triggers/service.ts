import { workspaceDomainCursor } from "../../../protocol/runtime/runtime-ui-protocol-types.js"
import { moduleServiceHandle } from "../../../infra/definitions/modules/module-service.js"
import { ownedCommandRunner } from "../../../infra/owned-command.js"
import type { ModuleProcessServices } from "../../app-service/executor/execution/module-service-host.js"
import { isSessionPendingDeletion } from "../../session/control/children/child-session-deletion.js"
import { createWatches } from "./lifecycle.js"
import { createForwarding } from "./forwarding.js"
import { observePull } from "./github.js"
import { deliverTrigger, receivedTrigger } from "./delivery.js"

export const triggerService = moduleServiceHandle<ReturnType<typeof createTriggerService>>("triggers")

/** Only a root chat may authorize work for itself or a directly bound child. */
export function createTriggerService(services: ModuleProcessServices) {
  const { projectionReader: reader, sessionManager, reportDeadline } = services
  const run = ownedCommandRunner(services.launcher)
  const watches = createWatches({
    reader, writer: services.eventWriter, now: Date.now, enabled: services.enabled,
    admit: (operation) => services.admitModule("triggers", operation), notify: services.notify,
    async authorized(ownerId, targetId) {
      const owner = await sessionManager.read(ownerId)
      if (owner?.kind !== "chat") return false
      if (targetId !== ownerId) {
        const child = await sessionManager.read(targetId)
        if (child?.kind !== "subagent" || child.launchedFrom?.parentSessionId !== ownerId) return false
      }
      return !await isSessionPendingDeletion(reader, targetId, sessionManager.read)
    },
    report: async (at) => { await reportDeadline?.("triggers", at) },
    observePull: (source, cursor, now, signal) => observePull(source, cursor, now, signal, run),
    deliver: (input) => deliverTrigger(services, input),
    received: (input) => receivedTrigger(services, input),
  })
  const forwarding = createForwarding(services, run, watches.wake)
  let selected: boolean | undefined
  const unsubscribe = services.onSelectionChanged(() => {
    if (selected === services.enabled()) return
    selected = services.enabled()
    services.publish({ cursor: workspaceDomainCursor("triggers"), payload: { kind: "runtime.invalidate", reason: "rebase" } })
    forwarding.restore()
    return watches.selectionChanged()
  })
  return {
    ...watches,
    start() { if (reportDeadline) forwarding.start() },
    closeAdmission() { watches.closeAdmission(); forwarding.close() },
    get available() { return reportDeadline !== undefined && services.enabled() },
    defaultUntil: () => services.configView().values.monitorPrsUntil,
    async dispose() {
      await unsubscribe()
      await Promise.all([watches.dispose(), forwarding.dispose()])
    },
  }
}
