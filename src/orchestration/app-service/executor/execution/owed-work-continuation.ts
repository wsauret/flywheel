import type { KeyedLanes } from "../../../../infra/async/ordered-lane.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { coalesceRepeats } from "../../../../infra/diagnostics/repeat-coalescer.js"
import type { AsyncEventStateReadSurface, AsyncEventWriter } from "../../../../infra/substrate/store/event-store-types.js"
import type { FrontendMutation, RuntimeClient } from "../../../../protocol/runtime/app-service-types.js"
import { WHOLE_WORKFLOW } from "../../../session/conversation/addressed-workflow-messages.js"
import { readChatTurnEndEvidence } from "../../../session/control/chat-session-run-evidence.js"
import { liveSessionControl } from "../../../session/control/live-session-control.js"
import { interruptOwedWork, listOwedWork, readOwedWork, type OwedWork } from "../../../session/control/owed-work.js"
import type { SessionManager } from "../../../session/manager.js"
import { readSessionMetadata } from "../../../session/metadata/catalog/session-metadata-store.js"
import type { RuntimeSupervisor } from "../../supervisor/runtime-supervisor-types.js"
import type { WorkflowController } from "../../../workflow-host/lifecycle/controller.js"

const log = Log.create({ service: "owed-work-continuation" })

/** A failed continuation stays owed and is tried again, so its failure
 *  records once and its repeats are one count. */
const failures = coalesceRepeats<string>({
  windowMs: 10 * 60_000,
  first: (id, error) => { log.warn("work that an exit cut could not be continued; it is tried again", { id, error }) },
  repeated: (id, repeats) => { log.warn("work that an exit cut could not be continued again", { id, count: repeats.count, windowMs: repeats.windowMs, error: repeats.events.at(-1) }) },
})

interface OwedWorkContinuationInput {
  readonly reader: AsyncEventStateReadSurface
  readonly writer: AsyncEventWriter
  readonly manager: Pick<SessionManager, "updateLifecycleState">
  /** Finishes the repair that the exit left the named sessions. */
  readonly settle: (sessionIds: readonly string[]) => Promise<void>
  /** The executor's one lane per session, where each continuation takes
   *  turns with a person's interrupt of its session. */
  readonly lanes: KeyedLanes
  readonly dispatch: RuntimeClient["dispatch"]
  readonly supervisor: Pick<RuntimeSupervisor, "activateSession">
  readonly workflows: Pick<WorkflowController, "resumeWorkflow">
  /** Ends the scripts that an earlier build saved for the agents of work that does not continue (ARCH-TOOLS-090). */
  readonly endSavedScripts: (work: OwedWork) => Promise<void>
  /** Told once a continuation has settled, however it ended, so the status
   *  every surface shows follows it. */
  readonly settled: (sessionId: string) => void
  /** Whether the executor's stop has begun. */
  readonly stopped: () => boolean
}

/** Continues all work of the project that an exit cut (ARCH-SESSIONS-039),
 *  each piece in the turn of its session. Answers how much could not be
 *  continued or read, which the account asks for again. A stop of the
 *  executor leaves the rest to the next start. */
export async function continueOwedWork(input: OwedWorkContinuationInput): Promise<number> {
  const { stopped } = input
  const { owed, unread } = await listOwedWork(input.reader, input.settle)
  for (const { id, error } of unread) failures.observe(id, errorMessage(error))
  let left = unread.length
  for (const work of await inOrder(input.reader, owed)) {
    const id = work.kind === "workflow" ? work.workflowId : work.sessionId
    if (stopped()) return left
    try {
      await input.lanes.run(id, () => continueOne(id))
      failures.end(id)
    } catch (error) {
      if (!stopped()) failures.observe(id, errorMessage(error))
      left += 1
    }
    input.settled(id)
  }
  return left

  /** Continues one session or run in its turn. Its state is read again
   *  there, so an interrupt that came first wins. */
  async function continueOne(id: string): Promise<void> {
    if (stopped()) return
    const work = await readOwedWork(input.reader, id)
    if (work === undefined || await runsAlready(work)) return
    // A chat that waited on background work waits again as its runner attaches.
    const restoresWait = work.kind === "chat"
      && (await readChatTurnEndEvidence(input.reader, work.conversationId, { restoreWait: true }))?.restoredWait !== undefined
    // Stop can close admission during any of the reads. Dispatch must not await again before it starts the work.
    if (stopped()) return
    const refusal = await dispatched(work, restoresWait)
    if (refusal === undefined) {
      log.info("the runtime continued work that an exit cut", { id, kind: work.kind })
      return
    }
    // A runtime that stops refuses what the next start continues.
    if (stopped()) return
    log.warn("work that an exit cut refused its continuation; it waits for the person", { id, kind: work.kind, refusal })
    await interruptOwedWork({ reader: input.reader, writer: input.writer, manager: input.manager, id, by: "runtime" })
    await input.endSavedScripts(work)
  }

  /** An earlier attempt can have started the work without its first record. */
  async function runsAlready(work: OwedWork): Promise<boolean> {
    if (work.kind === "workflow") return false
    const control = liveSessionControl(input.reader, work.sessionId)
    return work.kind === "subagent" ? control?.child !== undefined : await control?.state() === "running"
  }

  /** Starts the work again, and answers why it refused, or nothing. */
  async function dispatched(work: OwedWork, restoresWait: boolean): Promise<string | undefined> {
    if (work.kind === "workflow") {
      const outcome = await input.workflows.resumeWorkflow(work.workflowId, WHOLE_WORKFLOW, { wake: "exit" })
      return outcome.kind === "resumed" || outcome.kind === "already_running" ? undefined : outcome.kind
    }
    if (restoresWait) return await input.supervisor.activateSession(work.sessionId) ? undefined : "unavailable"
    return refusalOf(await input.dispatch(resumeMutation(work)))
  }
}

/** The Resume that continues a chat or a child. */
export function resumeMutation({ kind, sessionId }: { readonly sessionId: string; readonly kind: "chat" | "subagent" }): FrontendMutation {
  return kind === "chat" ? { type: "chat.resume", sessionId } : { type: "subagent.resume", sessionId }
}

/** Why a dispatched Resume refused, or nothing. */
export function refusalOf(result: unknown): string | undefined {
  if (typeof result !== "object" || result === null || !("ok" in result)) return "invalid answer"
  if (result.ok === true) return undefined
  return "error" in result && typeof result.error === "string" ? result.error : "refused"
}

/** A child under a chat continues first, so the chat, which its continuation
 *  opens, finds it running. A child under an agent of a workflow needs that
 *  agent's host, so it continues after the workflow, and a child of a child
 *  after its parent. */
async function inOrder(reader: AsyncEventStateReadSurface, owed: readonly OwedWork[]): Promise<readonly OwedWork[]> {
  const ranked = await Promise.all(owed.map(async (work) => {
    if (work.kind !== "subagent") return { work, rank: 1, depth: 0 }
    let depth = 0
    let session = await readSessionMetadata(reader, work.sessionId)
    while (session?.kind === "subagent") {
      depth += 1
      session = await readSessionMetadata(reader, session.launchedFrom.parentSessionId)
    }
    return { work, rank: session?.kind === "workflow-agent" ? 2 : 0, depth }
  }))
  return ranked.sort((left, right) => left.rank - right.rank || left.depth - right.depth).map(({ work }) => work)
}
