import { composeModuleHosts } from "../../../infra/definitions/modules/retained-operation-hosts.js"
import type { ChatInput, SessionInputProducer } from "../../../infra/substrate/events/chat-input.js"
import type { ModuleProcessServices } from "../../app-service/executor/execution/module-service-host.js"
import { readChatTurnEnd } from "../../session/control/chat-session-run-evidence.js"
import { liveSessionControl } from "../../session/control/live-session-control.js"
import { conversationPersonMessage } from "../../session/control/messaging/person-message-ledger.js"
import { installedChildSession, installedChildSessionHistory } from "../../session/control/module-session-operations.js"
import { awaitsContinuation } from "../../session/control/owed-work.js"
import { resumeWithinDeadline } from "../../session/control/resume-deadline.js"
import { queuedUserInputKey } from "../../session/conversation/queued-user-inputs.js"
import { conversationHoldsEntries } from "../../session/conversation/session-message-entries.js"
import { waitsForPerson } from "../../session/conversation/turn-end-record.js"
import type { Session } from "../../session/metadata/schemas.js"
import { missingCurrentExecutionCwd } from "../../session/metadata/session-execution-directory.js"
import type { Assignment } from "./lifecycle.js"

type Outcome = "accepted" | "busy" | "blocked" | "failed"

type Address = Pick<Assignment, "ownerId" | "targetId" | "watchId" | "batchId">

async function recipient(services: ModuleProcessServices, input: Address) {
  const { ownerId, targetId, watchId, batchId } = input
  const { sessionManager, projectionReader } = services
  const owner = await sessionManager.read(ownerId)
  if (owner?.kind !== "chat") return
  const root = ownerId === targetId
  const target = root ? owner : await sessionManager.read(targetId)
  if (!target || (!root && (target.kind !== "subagent" || target.launchedFrom.parentSessionId !== ownerId))) return
  const producer: SessionInputProducer = {
    kind: "session", sessionId: ownerId, conversationId: owner.conversationId, hop: 0,
    toolUseId: `watch:${watchId}:${batchId}`,
    envelope: { name: "Authorized watch", relation: root ? "other" : "parent", waits: false },
  }
  const key = queuedUserInputKey(producer, undefined)
  // Child activation commits its cell. A root commits the entry and start together.
  const recorded = async () => root
    ? (await conversationHoldsEntries(projectionReader, target.conversationId, [key])).has(key)
    : Boolean(await conversationPersonMessage(projectionReader, {
      sessionId: targetId, conversationId: target.conversationId, kind: target.kind,
    }, key))
  return { owner, target, producer, key, recorded }
}

/** Resolve an uncertain delivery before assigning newer evidence to its batch. */
export async function receivedTrigger(services: ModuleProcessServices, address: Address): Promise<boolean> {
  return Boolean(await (await recipient(services, address))?.recorded())
}

/** Admit only to the authorizing chat or its own completed child. An accepted
 *  batch is a receipt, even after the recipient has started another turn. */
export async function deliverTrigger(services: ModuleProcessServices, input: Assignment): Promise<Outcome> {
  const place = await recipient(services, input)
  if (!place) return "blocked"
  const { owner, target, producer, key, recorded } = place
  const { projectionReader } = services
  const { ownerId, targetId } = input
  if (await recorded()) return "accepted"
  if (!input.valid()) return "blocked"
  if (await awaitsContinuation(projectionReader, ownerId)) return "busy"
  if (target.kind === "chat") {
    const outcome = await deliverChat(services, input, owner, { producer, text: input.text }, key)
    // A parked loop takes its input through the mailbox. Until its save
    // point, keep the batch pending rather than acknowledge a volatile wake.
    return outcome === "accepted" && !await recorded() ? "busy" : outcome
  }
  if (target.kind !== "subagent") return "blocked"
  const child = installedChildSession(target.kind)
  if (!child) return "blocked"
  const run = (await installedChildSessionHistory().readRuns(projectionReader, targetId)).at(-1)
  if (run?.status === "created" || await awaitsContinuation(projectionReader, targetId)) return "busy"
  if (run?.status !== "completed") return "blocked"
  if (target.lifecycleState === "active") return "busy"
  const live = liveSessionControl(projectionReader, ownerId)
  if (live ? await live.state() === "interrupted" : waitsForPerson(await readChatTurnEnd(projectionReader, owner.conversationId))) return "blocked"
  const text = input.final ? input.text : `${input.text}\n\nRoutine handoffs stay with this agent. Start the handoff summary with READY:, DECISION:, FAILED:, PARTIAL: or FINAL: when the parent needs that outcome.`
  const answer = await resumeWithinDeadline({ entry: "subagent.resume" }, (window) => child.resume({
    ...services.directories, modules: services.modules, hosts: composeModuleHosts([]),
    reader: services.eventStore, projectionReader, writer: services.eventWriter,
    deliverNotification: services.executionEnvironment().deliverNotification,
    sessionId: targetId, session: target,
    window: { ...window, commit() {
      if (!input.valid()) throw new Error("The assignment was withdrawn before activation.")
      window.commit()
    } },
    assignment: { afterRunId: run.childRunId, message: { producer, text }, ...(!input.final ? { quietSuccess: true } : {}) },
  }))
  if (await recorded()) return "accepted"
  // The deadline can report a start while the activation write is still pending.
  if (answer.ok) return "busy"
  return input.valid() ? "failed" : "blocked"
}

async function deliverChat(services: ModuleProcessServices, input: Assignment, owner: Extract<Session, { kind: "chat" }>, message: ChatInput, key: string): Promise<Outcome> {
  const { ownerId: sessionId } = input
  const { conversationId } = owner
  const { projectionReader } = services
  const environment = services.executionEnvironment()
  if (await missingCurrentExecutionCwd(owner, services.directories.projectRoot, projectionReader, { sessionId, conversationId })) return "blocked"
  if (!await environment.openChatRunner(sessionId)) return "failed"
  const control = liveSessionControl(projectionReader, sessionId)
  if (!control) return "failed"
  const state = await control.state()
  if (state === "interrupted") return "blocked"
  if (state !== "idle") return "busy"
  await environment.authAdmission.admit(sessionId)
  if (!input.valid()) return "blocked"
  if (owner.lifecycleState === "inactive") await services.sessionManager.updateLifecycleState(sessionId, "active")
  // The pending batch is the durable hold. A queued input cell would let
  // project recovery commit a receipt before the runner admitted the turn.
  let refusal: Outcome = "busy"
  const result = await control.deliver({ ...message, dispatchIds: [key] }, (current) => {
    if (!input.valid() || current === "interrupted") refusal = "blocked"
    else if (current === "idle") return { status: "delivered", startsTurn: true }
    return { status: "refused", reason: "settled" }
  })
  return result.status === "delivered" ? "accepted" : refusal
}
