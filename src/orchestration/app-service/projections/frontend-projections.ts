import { outputCursor } from "../../../protocol/transcript/output-protocol-types.js"
import { createBudgetProtocolProjection } from "./catalog/budget-protocol-projection.js"
import { createFrontendProjection } from "./frontend-projection.js"
import { createSessionDetailProjection } from "./session-detail-projection.js"
import { createProjectFiles } from "./files/project-files.js"
import { createLinkedFiles } from "./files/linked-files.js"
import type { ProjectDirectories } from "../../../infra/platform/files/directory-authorities.js"
import { listFiles } from "../../agent-runtime/tools/files/ripgrep.js"
import { createOutputProjection } from "./output/output-projection.js"
import { createKeptOutputProjection } from "./output/kept-output-projection.js"
import { createShippedOutput } from "./output/shipped-output.js"
import { readOutputSequence } from "./output/output-sequence.js"
import { createQuestionProtocolProjection } from "./catalog/question-protocol-projection.js"
import { onReplyWaitsChanged, readReplyWaitViews } from "../../session/control/messaging/reply-waits.js"
import { createStatusProjection } from "./catalog/status-projection.js"
import { createWaitActivity } from "./catalog/wait-activity.js"
import type { RuntimeOwnership } from "../runtime/runtime-ownership.js"
import type { AsyncEventStateReadSurface, StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import type { RuntimeUiBus } from "./runtime-ui-bus.js"
import type { RuntimeUiPatch } from "../../../protocol/runtime/runtime-ui-protocol-types.js"
import type { SessionManager } from "../../session/manager.js"
import type { createSessionStore } from "../../session-store/store.js"
import type { TranscriptProjectionCache } from "./output/transcript-projection-cache.js"
import type { RuntimeBackgroundLane } from "../background/runtime-background-lane.js"
import type { CommandKeeper } from "../runtime/command-keeper.js"
import { createRuntimeSummaryProjection } from "./catalog/runtime-summary-projection.js"
import { createSessionPlacements } from "../../session/metadata/catalog/session-metadata-store.js"
import { workflowPlacements } from "../../module-contract/module-catalog.js"
import { awaitsContinuation } from "../../session/control/owed-work.js"
import { onLiveWorkChanged, savingInterrupt } from "../../session/control/live-session-control.js"
import { keptCommandsOf } from "../../session/command-handover.js"
import { readSessionDurationFromReader } from "../../session/runtime-facts/session-duration-projection.js"
import { sharedProcessorClaims } from "../../agent-runtime/tools/bash/execution/processor-claims.js"

interface FrontendProjectionDeps {
  readonly sessionStore: ReturnType<typeof createSessionStore>
  readonly manager: SessionManager
  readonly directories: Pick<ProjectDirectories, "projectRoot" | "stateDir" | "userDataRoot">
  readonly eventReader: AsyncEventStateReadSurface
  readonly projectionReader: AsyncEventStateReadSurface
  readonly onStored: (listener: (events: readonly StoredFact[]) => void) => () => void
  readonly bus: Pick<RuntimeUiBus<RuntimeUiPatch>, "publish" | "snapshotPosition">
  readonly transcriptCache: TranscriptProjectionCache
  readonly backgroundLane: RuntimeBackgroundLane
  readonly keeper: CommandKeeper
  /** Replaces the display of an open chat with its durable tail. */
  readonly refreshDisplay: (sessionId: string) => Promise<void>
}

/** The kernel protocol projections the app service reads and publishes
 *  through, each owned by the runtime scope so disposal runs in creation
 *  order. Module domains are served by the module protocol runtimes the
 *  composition root constructs beside these. */
export async function createFrontendProjections(scope: RuntimeOwnership, deps: FrontendProjectionDeps) {
  const { sessionStore, manager, directories, eventReader, projectionReader, bus, transcriptCache } = deps
  const { projectRoot } = directories
  const eventStore = { onStored: deps.onStored }
  const summaries = scope.own("runtime-summary-projection", createRuntimeSummaryProjection({
    workflowPlacements: workflowPlacements(projectionReader),
    context: { projectRoot },
    background: deps.backgroundLane,
    sessionPlacements: createSessionPlacements(projectionReader),
    onStored: eventStore.onStored,
  }), (owned) => { owned.dispose() })
  const waitActivity = scope.own("wait-activity", createWaitActivity({ sessionStore }), (owned) => { owned.dispose() })
  const projection = scope.own("frontend-projection", createFrontendProjection({ sessionStore, manager, projectRoot, summaries, waitActivity }), (owned) => { owned.dispose() })
  // The session store's output and the keeper's live tails publish on one
  // cursor, so they share the one owner of what that cursor's clients hold.
  const shippedOutput = createShippedOutput({ publish: bus.publish })
  const outputProjection = scope.own("output-projection", createOutputProjection({ sessionStore, keptOutput: deps.keeper, shipped: shippedOutput, projector: transcriptCache.projector, cutCard: transcriptCache.cutCard, onStored: deps.onStored, onLiveWorkChanged: (listener) => onLiveWorkChanged(projectionReader, listener) }), (owned) => { owned.dispose() })
  const statusProjection = scope.own("status-projection", createStatusProjection({
    sessionStore,
    publish: bus.publish,
    flushOutput: outputProjection.flush,
    outputPosition: (sessionId) => bus.snapshotPosition({ kind: "cursor", cursor: outputCursor(sessionId) }),
    savingInterrupt: (sessionId) => sessionStore.activeRunner(sessionId)?.savingPersonInterrupt ?? savingInterrupt(eventReader, sessionId),
    awaitsContinuation: (sessionId) => awaitsContinuation(projectionReader, sessionId),
    recordedActiveMs: async (sessionId) => (await readSessionDurationFromReader(projectionReader, sessionId)).accumulatedActiveMs,
    onStored: eventStore.onStored,
    handedOver: { commands: (sessionId) => keptCommandsOf(eventReader, sessionId), liveCommands: deps.keeper.liveCommands, onChange: deps.keeper.onChange },
    replyWaits: {
      addressees: (sessionId) => readReplyWaitViews(projectionReader, manager.read, sessionId),
      onChange: (listener) => onReplyWaitsChanged(projectionReader, listener),
    },
    processorHolds: sharedProcessorClaims(),
  }), (owned) => { owned.dispose() })
  const budgetProjection = scope.own("budget-projection", createBudgetProtocolProjection({
    sessionStore,
    summaries,
    publish: bus.publish,
  }), (owned) => { owned.dispose() })
  const questionProjection = scope.own("question-projection", createQuestionProtocolProjection({ reader: projectionReader, onStored: eventStore.onStored, publish: bus.publish }), (owned) => { owned.dispose() })
  const historyProjection = createSessionDetailProjection({ sessionStore, keptOutput: deps.keeper, manager, reader: eventReader, projectionReader, projectRoot, transcriptCache, summaries, shipped: shippedOutput, processorHolds: sharedProcessorClaims() })
  scope.own("kept-output-projection", createKeptOutputProjection({
    keeper: deps.keeper,
    projectSettled: (sessionId, change) => {
      const entry = sessionStore.get(sessionId)
      if (entry?.runner) entry.runner.applyProjectionEvent(change.event)
      // An open entry that no runner holds, such as one whose runner could
      // not attach, shows the durable row that the settlement recorded.
      else if (entry) return deps.refreshDisplay(sessionId)
    },
    readSequence: async (sessionId) => {
      // Kept output belongs to a session with durable metadata, so a session
      // without it fails the read instead of answering an empty transcript.
      const session = await manager.read(sessionId)
      if (!session) throw new Error(`session ${sessionId} has no durable metadata`)
      return readOutputSequence(sessionId, session, { sessionStore, keptOutput: deps.keeper, reader: eventReader, projectionReader, projectRoot, transcriptCache })
    },
    shipped: shippedOutput,
  }), (owned) => { owned.dispose() })
  const projectFiles = createProjectFiles({ projectRoot, listFiles })
  const linkedFiles = createLinkedFiles({ directories, directoryOf: historyProjection.directoryOf })
  return { summaries, projection, outputProjection, statusProjection, budgetProjection, questionProjection, historyProjection, projectFiles, linkedFiles }
}
