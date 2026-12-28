import type { ProjectDirectories } from "../../../../src/infra/platform/files/directory-authorities.js"
import type { StoredFact } from "../../../../src/infra/substrate/store/event-store-types.js"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths.js"
import { createRuntimeEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createProjectStateClient } from "../../../../src/orchestration/app-service/project-state/project-state-client.js"
import { decodeProjectStateRequest, encodeProjectStateResponseFrame, operationUnits, type ProjectStateResponseFrame } from "../../../../src/orchestration/app-service/project-state/project-state-protocol.js"
import { createProjectStateSessionsService } from "../../../../src/orchestration/app-service/project-state/project-state-sessions.js"
import { createProjectStateService } from "../../../../src/orchestration/app-service/project-state/worker/project-state-worker.js"
import { deleteSupersededStep, incrementalVacuumStep } from "../../../../src/orchestration/session/persistence/storage/event-store-maintenance.js"
import { eraseDeletedSessionsStep } from "../../../../src/orchestration/session/persistence/storage/deleted-session-erase.js"
import { admitStagedContentSweep, removeStagedContentStep } from "../../../../src/orchestration/session/persistence/storage/staged-content-sweep.js"
import { createSessionManager, type SessionMetadataChange } from "../../../../src/orchestration/session/manager.js"
import { sharedPromptTextWriter } from "../../../../src/orchestration/workspace-state/migrations/shared-prompt-text.js"
import { prepareWorkspaceState } from "../../../../src/orchestration/workspace-state/workspace-state.js"
import { projectFolders } from "../../../helpers/directories.js"

export interface ServedProjectStateOptions {
  /** Lets the writer run maintenance steps on the store. It awaits
   *  `enterHistoryCorrection` before it answers each history correction, so a
   *  case can hold that step. Without this option every maintenance step
   *  fails its request. */
  readonly maintenance?: { readonly enterHistoryCorrection: () => Promise<void> }
}

const unexpected = (step: string) => () => { throw new Error(`unexpected ${step}`) }

/** A prepared project whose state is served on this thread as the account
 *  serves it: the store's one writer behind a state client. `requests` lists
 *  the kind of every operation that reached the writer, in order. `close`
 *  closes the client and releases the workspace generation; the caller owns
 *  the directories. */
export function servedProjectState(directories: ProjectDirectories, options: ServedProjectStateOptions = {}) {
  const prepared = prepareWorkspaceState(directories)
  const dbFile = resolveEventStoreDbFile(directories.stateDir)
  const store = createRuntimeEventStore(dbFile)
  const requests: string[] = []
  let response: ((frame: ProjectStateResponseFrame) => boolean) | undefined
  let stored: ((value: readonly StoredFact[]) => void) | undefined
  let changed: ((value: SessionMetadataChange) => void) | undefined
  const maintenance = options.maintenance
  const service = createProjectStateService({
    reader: store,
    recover: async () => { throw new Error("unexpected recovery") },
    owedRecoveries: () => [],
    settleRecovery: async () => {},
    historyCorrection: { corrected: async () => { await maintenance?.enterHistoryCorrection(); return "clean" } },
    appendWriteItem: store.writerLane.appendWriteItem,
    pruneSupersededEvents: store.pruneSupersededEvents,
    pruneSupersededKeyedEvents: (aggregate, type, key) => store.pruneSupersededKeyedEvents(aggregate, type, key),
    eraseDeletedSessionsStep: maintenance ? (sessionIds) => eraseDeletedSessionsStep(dbFile, sessionIds) : unexpected("erase of deleted sessions"),
    pruneSupersededStep: maintenance ? (eventType, positions) => deleteSupersededStep(dbFile, { eventType, positions }) : unexpected("superseded prune"),
    incrementalVacuumStep: maintenance ? (pages) => incrementalVacuumStep(dbFile, pages) : unexpected("incremental vacuum"),
    sweepableContentOpen: maintenance ? () => admitStagedContentSweep(dbFile, prepared.generation.ifSoleOwner) ? store.openId : null : unexpected("sweep of staged content"),
    removeStagedContentStep: maintenance ? (nodes) => removeStagedContentStep(dbFile, nodes) : unexpected("sweep of staged content"),
    sharePromptText: maintenance ? sharedPromptTextWriter(dbFile) : { rewrite: unexpected("move of prompt text"), settle: unexpected("move of prompt text") },
    sessions: createProjectStateSessionsService(createSessionManager({ ...projectFolders(directories.projectRoot), executionCwd: directories.projectRoot, store, writer: store })),
    async *commandFolds() {},
    notifySessionChange: (change) => changed?.(change),
    onStored: store.onStored,
    notifyStored: (events) => stored?.(events),
    close: () => store.close(),
  })
  const state = createProjectStateClient({
    send(request, encoded) {
      const decoded = decodeProjectStateRequest(structuredClone(encoded))
      if (!decoded) throw new Error("Invalid state request")
      requests.push(decoded.operation.kind)
      void service.enqueue(decoded.lane, decoded.operation, { bytes: encoded.byteLength, units: operationUnits(decoded.operation) }).then((served) => {
        if (response?.(encodeProjectStateResponseFrame({ id: decoded.id, ...served })) === false) throw new Error("Invalid state response")
      })
    },
    onResponse(listener) { response = listener },
    onClose() {},
    onStored(listener) { stored = listener; return () => { stored = undefined } },
    onSessionChange(listener) { changed = listener; return () => { changed = undefined } },
    close: () => service.close(),
  })
  return {
    state, store, requests,
    async close() { await state.close(); prepared.generation.release() },
  }
}
