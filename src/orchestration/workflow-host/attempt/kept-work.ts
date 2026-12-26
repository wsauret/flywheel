import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { unlandedText, type UnlandedWork } from "../../../infra/substrate/file-mutations/unlanded-work.js"
import type { AsyncEventStateReadSurface, AsyncEventWriter } from "../../../infra/substrate/store/event-store-types.js"
import { agentRecords } from "../../../workflows/schema/workflow-schema.js"
import { startedAgents } from "../../../workflows/vm/host/host-commit-controller.js"
import { loadQueueSnapshotFromReader } from "../../../workflows/vm/recovery/workflow-view.js"
import { landKeptWork } from "../../agent-runtime/runner/agent-environment.js"
import { workflowRunReader } from "../../module-contract/module-catalog.js"
import { composeFirstPartyModules } from "../../module-contract/module-composition.js"
import { executionEnvironmentsFromComposition } from "../../module-contract/module-execution-environments.js"
import { completionWorkIds } from "../../session/control/background-work/background-work-notifications.js"
import { liveSessionControls } from "../../session/control/live-session-control.js"
import { holdQueuedBackgroundNotification, readConversationBackgroundNotifications, type QueuedBackgroundNotification } from "../../session/conversation/queued-background-notifications.js"
import { tryOpenConversationTree } from "../../session/conversation/tree/conversation-tree-handle.js"
import { recordedExecutionCwd } from "../../session/metadata/session-execution-directory.js"
import { workflowMembershipReader } from "../../session/metadata/workflow-membership.js"
import type { WorkflowRunRecord } from "../../session/metadata/workflow-run-record.js"
import { canceledWorkText } from "../runner-types.js"
import { replacedAttemptSession } from "./replaced-session.js"

const log = Log.create({ service: "work-landing" })

interface FinalRun {
  /** The reader that keys the live sessions of this process. */
  readonly reader: AsyncEventStateReadSurface
  readonly projectionReader: AsyncEventStateReadSurface
  readonly writer: AsyncEventWriter
  readonly projectRoot: string
  readonly workflowId: string
  readonly run: WorkflowRunRecord
}

/** The entry that keeps in an agent's own conversation what a Cancel could not land, because control holds the attempt as
 *  interrupted and names no such work. */
export function unlandedWorkEntry(attemptId: string, work: UnlandedWork) {
  return { id: `unlanded-work:${attemptId}`, content: unlandedText(work), displayOnly: true } as const
}

/** Ends the work of a run that a Cancel or a deletion made final. `abort`, called at once, tears down the host that runs
 *  it, and each agent of that host lands its own work. An agent that no process runs, such as one that an exit left, lands
 *  here. Resolves with the notices that this left held for the parent, which name the work that did not land, so that the
 *  caller delivers only those. */
export async function endRunWork(input: FinalRun, abort: () => Promise<boolean | void>): Promise<readonly QueuedBackgroundNotification[]> {
  const { projectionReader: reader, writer, workflowId } = input
  const { parentSessionId, conversationId } = input.run.launchedFrom
  const held = () => readConversationBackgroundNotifications(reader, parentSessionId, conversationId)
  // Read before the teardown, which ends the control of each agent that lands for itself.
  const live = new Set(liveSessionControls(input.reader).map(({ sessionId }) => sessionId))
  const [before] = await Promise.all([held(), abort()])
  const earlier = new Set(before.map(({ key }) => key))
  const agents = await waitingAgents(input, live)
  const unlanded = (await Promise.all(agents.map(async (agent) => {
    const work = (await landKeptWork({ ...agent.launch, reader }))?.unlanded
    return work ? [{ ...agent, work }] : []
  }))).flat()
  if (unlanded.length > 0) {
    // The host's own notice can wait under the key without the suffix.
    await holdQueuedBackgroundNotification(writer, parentSessionId, conversationId, canceledWorkText(workflowId, unlanded.map(({ name, work }) => ({ agent: name, work }))), `workflow-unlanded:${workflowId}:kept`)
    for (const { attemptId, conversation, work } of unlanded) {
      const tree = await tryOpenConversationTree({ ...conversation, store: reader, writer })
      const { id, ...entry } = unlandedWorkEntry(attemptId, work)
      try { await tree?.appendMessage({ kind: "system", ...entry }, id) } finally { tree?.dispose() }
    }
  }
  // The sweep of the parent's children delivers each completion itself.
  return (await held()).filter(({ key }) => !earlier.has(key) && completionWorkIds(key).length === 0)
}

/** The agents of a run whose attempt is not final and whose session is not `live`, with the facts of their launch. None when
 *  no installed module contributes environments, because the project's computer then has every change. */
async function waitingAgents({ projectionReader: reader, projectRoot, workflowId, run }: FinalRun, live: ReadonlySet<string>) {
  if (!executionEnvironmentsFromComposition(composeFirstPartyModules(), true)) return []
  try {
    const view = await loadQueueSnapshotFromReader(reader, workflowId)
    const started = startedAgents(view)
    if (started.length === 0) return []
    const attempts = new Map(view?.attempts.map((attempt) => [attempt.id, attempt]))
    const members = workflowMembershipReader(reader)
    const recorded = (await workflowRunReader(reader).readDefinitionLineage(workflowId)).definitions[`workflow:${run.workflowDefinitionId}`]
    const records = recorded?.kind === "workflow" ? agentRecords(recorded.definition) : undefined
    return (await Promise.all(started.map(async ({ attemptId, conversationId }) => {
      const attempt = attempts.get(attemptId)
      const sessionId = (await members.conversation(workflowId, conversationId))?.sessionId
      if (!attempt || sessionId === undefined || live.has(sessionId)) return []
      const keys = records?.get(attempt.definitionId)?.keys
      return [{
        attemptId, name: attempt.name, conversation: { sessionId, conversationId },
        launch: {
          sessionId, projectRoot, executionCwd: recordedExecutionCwd(run, projectRoot),
          publishes: keys?.persona === "ship", needsThisComputer: keys?.needs_this_computer === true,
          replacedSession: () => replacedAttemptSession(reader, workflowId, attemptId, sessionId),
        },
      }]
    }))).flat()
  } catch (error) {
    // Unreadable history never holds back a Cancel or a deletion.
    log.warn("the agents of an ended workflow could not be read, so the work that they keep does not land", { sessionId: workflowId, error: errorMessage(error) })
    return []
  }
}
