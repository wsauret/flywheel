import type { persistentProtocol } from "../../../protocol/modules/persistent-mode.js"
import { sessionDomainCursor } from "../../../protocol/runtime/runtime-ui-protocol-types.js"
import type { ModuleProtocolRuntime, ModuleProtocolServices } from "../../app-service/module-protocol-host.js"
import type { ReplayedSession } from "../../session/metadata/schemas.js"
import { createPersistentProjection, persistentChoice } from "./state.js"

type PersistentServices = Pick<ModuleProtocolServices, "onStored" | "projectionReader" | "publish" | "snapshotPosition"> & {
  readonly sessionStore: { get(sessionId: string): Pick<ReplayedSession, "kind"> | undefined }
  readonly manager: { read(sessionId: string): Promise<Pick<ReplayedSession, "kind"> | null> }
}

/** The client gates the label by module selection. Keep the saved choice available
 *  so a chat opened while disabled shows it as soon as the module returns. */
export function createPersistentProtocol(services: PersistentServices): ModuleProtocolRuntime<typeof persistentProtocol> {
  const dispose = services.onStored((facts) => {
    for (const fact of facts) {
      if (fact.type !== "persistent.mode.changed") continue
      services.publish({
        cursor: sessionDomainCursor("persistent-mode", fact.sessionId),
        payload: { kind: "persistent.changed", mode: persistentChoice(fact).mode },
      })
    }
  })
  return {
    serve: {
      persistentSnapshot: async ({ sessionId }) => {
        const snapshotPosition = services.snapshotPosition({ kind: "cursor", cursor: sessionDomainCursor("persistent-mode", sessionId) })
        const kind = services.sessionStore.get(sessionId)?.kind ?? (await services.manager.read(sessionId))?.kind
        const mode = kind === undefined || kind === "workflow" ? null : await createPersistentProjection(services.projectionReader, sessionId).replay()
        return { mode, snapshotPosition }
      },
    },
    mutate: {},
    dispose,
  }
}
