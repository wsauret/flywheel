import { installedModules, workflowRunOwner, workflowRunReader, type FirstPartyModule } from "../../module-contract/module-catalog.js"
import type { ChildSessionPorts, ChildStopAnswer, ModuleChildSession, ModuleChildSessionHistory, ModuleRetainedOperationAuthority, ModuleRetainedOperationContribution, ModuleSessionDeletion } from "../../module-contract/module-seams.js"
import type { SessionManager } from "../manager.js"
import type { ReplayedSession } from "../metadata/schemas.js"
import { readToolExecution } from "../runtime-facts/tool-execution-projection.js"
import { workflowMembershipReader } from "../metadata/workflow-membership.js"
import type { WorkflowRunRecord } from "../metadata/workflow-run-record.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { readWorkflowControlStatuses } from "../../../workflows/vm/recovery/control-status.js"
import { isFinalWorkflow, readChildCall } from "./chat-session-run-evidence.js"
import { isFinalSubagentRun } from "./child-continuation.js"

const log = Log.create({ service: "child-cancel" })

export function installedChildSessionHistory(modules: readonly FirstPartyModule[] = installedModules()): ModuleChildSessionHistory {
  const histories = modules.flatMap((module) => module.childSessionHistory ? [module.childSessionHistory] : [])
  if (histories.length !== 1) throw new Error(`Expected one installed child-session history owner, found ${histories.length}`)
  const history = histories[0]
  if (!history) throw new Error("Installed child-session history owner is missing")
  return history
}

/** Installed module owners that can prove deterministic continuation work. */
export function retainedOperationContinuations() {
  return installedModules().flatMap((module) =>
    (module.retainedOperations ?? []).flatMap((operation) =>
      operation.continuation ? [operation.continuation] : []))
}

export function installedSessionAdmission() {
  return installedModules().flatMap((module) => module.sessionAdmission ? [module.sessionAdmission] : [])
}

/** In-flight kinds whose acceptance or retirement changes session controls. */
export function retainedOperationKinds(): readonly string[] {
  return installedModules().flatMap((module) => (module.retainedOperations ?? []).map((operation) => operation.kind))
}

/** Binds every installed module's retained-operation authority over one
 *  composition's reader, writer, and hosts. The kinds the state Worker admits
 *  (`retainedOperationKinds`) come from the same installed list, so each
 *  admitted kind has exactly one authority here. */
export function bindRetainedOperations(input: Parameters<ModuleRetainedOperationContribution["bind"]>[0]): readonly ModuleRetainedOperationAuthority[] {
  return installedModules().flatMap((module) => (module.retainedOperations ?? []).map((operation) => operation.bind(input)))
}

export async function hasPendingRetainedOperation(
  reader: Parameters<ModuleRetainedOperationContribution["pending"]>[0],
  sessionId: string,
  conversationId: string,
): Promise<boolean> {
  for (const module of installedModules()) {
    for (const operation of module.retainedOperations ?? []) {
      if (await operation.pending(reader, sessionId, conversationId)) return true
    }
  }
  return false
}

/** Settles the installed kind owner without granting execution authority. */
export async function settleInstalledSessionDeletion(input: Parameters<ModuleSessionDeletion["settle"]>[0]): Promise<void> {
  for (const module of installedModules()) {
    if (module.sessionDeletion?.kind === input.session.kind) await module.sessionDeletion.settle(input)
  }
}

/** The settlement of a person's Stop of the child that one parent call
 *  launched, or undefined when the call launched no child or no installed
 *  module owns the child's kind, so the caller decides before it settles
 *  anything. */
export type SessionStops = (parentSessionId: string, toolUseId: string) => Promise<(() => Promise<ChildStopAnswer>) | undefined>

/** The installed owner of the children of one session kind, or nothing for
 *  a kind that no installed module launches as a child. */
export function installedChildSession(kind: ModuleChildSession["kind"]): ModuleChildSession | undefined {
  return installedModules().find((module) => module.childSession?.kind === kind)?.childSession
}

/** One current child of a parent session and its own metadata, whose launch
 *  binding names the parent and, for a call-launched child, the launching
 *  call. */
export interface LaunchedChild {
  readonly sessionId: string
  readonly session: Extract<ReplayedSession, { kind: "subagent" | "workflow-agent" }>
}

/** The current children of one parent, in link order, from the durable
 *  relationship that both sides record: the parent's live link and the
 *  child's launch binding to that parent. `unreadable` counts the linked
 *  sessions whose metadata does not read, so their launching calls are
 *  unknown. Store read failures propagate. */
export async function readLaunchedChildren(read: SessionManager["read"], parentSessionId: string): Promise<{ readonly children: readonly LaunchedChild[]; readonly unreadable: number }> {
  const linked = await Promise.all(((await read(parentSessionId))?.childSessionIds ?? []).map(async (sessionId) => ({ sessionId, session: await read(sessionId) })))
  const children: LaunchedChild[] = []
  let unreadable = 0
  for (const { sessionId, session } of linked) {
    if (!session) unreadable++
    else if ((session.kind === "subagent" || session.kind === "workflow-agent") && session.launchedFrom.parentSessionId === parentSessionId) children.push({ sessionId, session })
  }
  return { children, unreadable }
}

/** One child that a Cancel ends: a subagent session, or a workflow with its
 *  run record. */
export type CancelTarget =
  | { readonly kind: "subagent"; readonly sessionId: string; readonly session: ReplayedSession }
  | { readonly kind: "workflow"; readonly workflowId: string; readonly run: WorkflowRunRecord }

type CancelPorts = ChildSessionPorts & { readonly read: SessionManager["read"] }

/** The Cancel of one child by a person or by its parent agent, through its
 *  kind's installed owner. A Cancel is final, so once the owner answers that
 *  the child is canceled, every non-final child that the canceled child
 *  owns is canceled too before the answer returns: a subagent's own
 *  children, and the children of each agent of a workflow, each by the same
 *  actor (ARCH-SESSIONS-016). Runtime teardown never reaches here, so it
 *  never cascades a Cancel. A final child of the cascade is left as it is.
 *  A non-final one that refuses, such as one that a concurrent Resume
 *  moved, is read again and canceled once more; if it still refuses, the
 *  answer says that the Cancel was not confirmed, because non-final work
 *  remains under the canceled child. */
export async function cancelChild(input: CancelPorts, target: CancelTarget, by: "person" | "agent"): Promise<ChildStopAnswer> {
  const { read, ...ports } = input
  let answer: ChildStopAnswer
  if (target.kind === "workflow") answer = await workflowRunOwner().work.stop({ ...ports, workflowId: target.workflowId, run: target.run, by })
  else {
    const owner = installedChildSession("subagent")
    if (!owner) return { ok: false, error: "No installed module owns subagent children." }
    answer = await owner.stop({ ...ports, sessionId: target.sessionId, session: target.session, by })
  }
  if (!answer.ok) return answer
  const owners = target.kind === "workflow"
    ? (await workflowMembershipReader(input.projectionReader).list(target.workflowId)).map(({ sessionId }) => sessionId)
    : [target.sessionId]
  const owned = (await Promise.all(owners.map(async (owner) => [
    ...(await readLaunchedChildren(read, owner)).children.flatMap(({ sessionId, session }) => session.kind === "subagent" ? [sessionId] : []),
    ...(await workflowRunReader(input.projectionReader).listForParent(owner)).map(({ workflowId }) => workflowId),
  ]))).flat()
  const refused: string[] = []
  await Promise.all(owned.map(async (childId) => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const child = await nonFinalChild(input, childId)
      if (!child || (await cancelChild(input, child, by)).ok) return
    }
    refused.push(childId)
  }))
  if (owned.length > 0) log.info("cancel cascaded to owned children", { sessionId: target.kind === "workflow" ? target.workflowId : target.sessionId, by, children: owned.length, refused: refused.length })
  return refused.length === 0 ? answer : { ok: false, error: `This child is canceled, but its own children ${refused.join(", ")} did not cancel. Cancellation was not confirmed.` }
}

/** The child as a Cancel targets it, read fresh, or nothing for a child that
 *  is final (completed or canceled) or no longer reads: the one finality
 *  predicate of its kind decides (PI-AGENT-072, PI-INTERACTION-115). */
async function nonFinalChild(input: CancelPorts, childId: string): Promise<CancelTarget | undefined> {
  const workflow = await workflowRunReader(input.projectionReader).read(childId)
  if (workflow) {
    const status = (await readWorkflowControlStatuses(input.projectionReader, [childId])).get(childId)
    return isFinalWorkflow(status, await readChildCall(input.projectionReader, workflow.launchedFrom)) ? undefined : { kind: "workflow", workflowId: childId, run: workflow }
  }
  const session = await input.read(childId)
  if (session?.kind !== "subagent") return undefined
  const run = (await installedChildSessionHistory().readRuns(input.projectionReader, childId)).at(-1)
  return run === undefined || isFinalSubagentRun(run.status) ? undefined : { kind: "subagent", sessionId: childId, session }
}

/** Binds every installed kind owner's Cancel, a person's, over one
 *  composition's ports. It finds the child from the durable relationship
 *  that both sides record, never from a runner's memory. Only a call that
 *  opens a child's own view can have launched one, so the Stop of any other
 *  call, such as a background command's, reads no child. */
export function bindSessionStops(input: CancelPorts): SessionStops {
  const { read } = input
  return async (parentSessionId, toolUseId) => {
    if ((await readToolExecution(input.projectionReader, parentSessionId, toolUseId))?.childHasOwnViewport !== true) return undefined
    const workflow = (await workflowRunReader(input.projectionReader).listForParent(parentSessionId))
      .find(({ run }) => run.launchedFrom.toolUseId === toolUseId)
    if (workflow) return () => cancelChild(input, { kind: "workflow", ...workflow }, "person")
    const { children } = await readLaunchedChildren(read, parentSessionId)
    const child = children.find(({ session }) => session.kind === "subagent" && session.launchedFrom.toolUseId === toolUseId)
    return child && installedChildSession("subagent") ? () => cancelChild(input, { kind: "subagent", ...child }, "person") : undefined
  }
}
