import { awaitedWorkStep } from "./working-step.js"
import type { Unsubscribe } from "../../../../protocol/runtime/app-service-types.js"
import { isTurnAtRest } from "../../../../protocol/runtime/app-service-types.js"
import { entryActivity } from "../../../session-store/activity.js"
import type { SessionEntry, SessionStoreReader } from "../../../session-store/types.js"

/** A row of the session list is read at a glance, so the words of a waiting
 *  chat change at most this often, however many agents work under it. */
const STEP_INTERVAL_MS = 1_000

/** What each chat that waits on background work says in its row, in place of
 *  the step of an open turn: how many it waits on and what they do now
 *  (`awaitedWorkStep`). It joins a chat's awaited work, which the chat's
 *  registry writes to its store entry, to the store entries of the agents
 *  that do the work, and follows only the store's change signal: it reads
 *  nothing durable. A turn that waits names each child it waits on. A turn at
 *  rest, such as an interrupted one, waits on none, so its words leave out the
 *  children that a person interrupted: they do no work. */
export interface WaitActivity {
  /** The words of the chat's awaited work, or nothing when it waits on none. */
  step(sessionId: string): string | undefined
  /** Tells the chats whose words changed. */
  subscribe(listener: (sessionIds: ReadonlySet<string>) => void): Unsubscribe
  dispose(): void
}

interface WaitActivityDeps {
  readonly sessionStore: SessionStoreReader
  readonly stepIntervalMs?: number
  readonly now?: () => number
}

interface Waiter {
  /** The entry's list, whose identity tells a change of the awaited work, and whether the entry's turn was at rest. */
  listed: SessionEntry["awaitedWork"]
  atRest: boolean
  /** The part of the list that the words name. */
  work: SessionEntry["awaitedWork"]
  /** The step of each awaited agent that shows one. The agent whose step changed last is last. */
  readonly steps: Map<string, string>
  /** The words that the chat's row shows now. */
  step: string | undefined
  publishedAt: number
  timer: ReturnType<typeof setTimeout> | undefined
}

type WorkKey = `session:${string}` | `workflow:${string}`

export function createWaitActivity(deps: WaitActivityDeps): WaitActivity {
  const { sessionStore } = deps
  const interval = deps.stepIntervalMs ?? STEP_INTERVAL_MS
  const now = deps.now ?? (() => performance.now())
  const waiters = new Map<string, Waiter>()
  /** The chat that waits on each agent session and each workflow. */
  const waiterOf = new Map<WorkKey, string>()
  /** The live agents of each workflow, and the workflow of each such agent. */
  const agentsOf = new Map<string, Set<string>>()
  const workflowOf = new Map<string, string>()
  const listeners = new Set<(sessionIds: ReadonlySet<string>) => void>()

  function tell(sessionId: string): void {
    const told = new Set([sessionId])
    for (const listener of listeners) listener(told)
  }

  function publish(sessionId: string, waiter: Waiter): void {
    clearTimeout(waiter.timer)
    waiter.timer = undefined
    const count = { agents: 0, workflows: 0, commands: 0, replies: 0 }
    let name: string | undefined
    for (const item of waiter.work) {
      if (item.kind === "reply") { count.replies++; continue }
      name = item.name ?? name
      if (item.kind === "agent") count.agents++
      else if (item.kind === "command") count.commands++
      else {
        const running = agentsOf.get(item.workflowId)?.size ?? 0
        if (running === 0) count.workflows++
        else count.agents += running
      }
    }
    let activity: string | undefined
    for (const step of waiter.steps.values()) activity = step
    const step = awaitedWorkStep({ ...count, activity, name })
    waiter.publishedAt = now()
    if (step === waiter.step) return
    waiter.step = step
    tell(sessionId)
  }

  /** Publishes at once when the row has rested for the interval, else once at its end. */
  function schedule(sessionId: string, waiter: Waiter): void {
    if (waiter.timer !== undefined) return
    const remaining = interval - (now() - waiter.publishedAt)
    if (remaining <= 0) publish(sessionId, waiter)
    else waiter.timer = setTimeout(() => { publish(sessionId, waiter) }, remaining)
  }

  function unlink(sessionId: string, waiter: Waiter): void {
    for (const item of waiter.work) {
      const key: WorkKey | undefined = item.kind === "agent" && item.sessionId !== undefined ? `session:${item.sessionId}` : item.kind === "workflow" ? `workflow:${item.workflowId}` : undefined
      if (key !== undefined && waiterOf.get(key) === sessionId) waiterOf.delete(key)
    }
  }

  function drop(sessionId: string, waiter: Waiter): void {
    unlink(sessionId, waiter)
    clearTimeout(waiter.timer)
    waiters.delete(sessionId)
    // The end of the wait shows at once: its words never outlast it.
    if (waiter.step !== undefined) tell(sessionId)
  }

  function chatChanged(sessionId: string, entry: SessionEntry): void {
    const held = waiters.get(sessionId)
    const listed = entry.awaitedWork
    if (listed.length === 0) {
      if (held) drop(sessionId, held)
      return
    }
    const atRest = isTurnAtRest({ activity: entryActivity(entry), waitingOnBackgroundWork: entry.waitingOnBackgroundWork })
    if (held?.listed === listed && held.atRest === atRest) return
    if (held) unlink(sessionId, held)
    const work = atRest ? listed.filter((item) => !("interrupted" in item)) : listed
    const waiter: Waiter = held ?? { listed, atRest, work, steps: new Map(), step: undefined, publishedAt: -Infinity, timer: undefined }
    Object.assign(waiter, { listed, atRest, work })
    waiters.set(sessionId, waiter)
    const awaited = new Set<string>()
    for (const item of work) {
      if (item.kind === "agent" && item.sessionId !== undefined) {
        waiterOf.set(`session:${item.sessionId}`, sessionId)
        awaited.add(item.sessionId)
      } else if (item.kind === "workflow") {
        waiterOf.set(`workflow:${item.workflowId}`, sessionId)
        for (const agent of agentsOf.get(item.workflowId) ?? []) awaited.add(agent)
      }
    }
    for (const agent of waiter.steps.keys()) if (!awaited.has(agent)) waiter.steps.delete(agent)
    for (const agent of awaited) {
      const step = sessionStore.get(agent)?.step
      if (step !== undefined && !waiter.steps.has(agent)) waiter.steps.set(agent, step)
    }
    // The named work changes only when work or the turn starts or ends, so its count is never paced.
    publish(sessionId, waiter)
  }

  function agentChanged(sessionId: string, entry: SessionEntry): void {
    let joined = false
    if (entry.kind === "workflow-agent" && !workflowOf.has(sessionId)) {
      workflowOf.set(sessionId, entry.workflowId)
      const agents = agentsOf.get(entry.workflowId) ?? new Set<string>()
      agentsOf.set(entry.workflowId, agents)
      agents.add(sessionId)
      joined = true
    }
    const waits = waiterOf.get(`session:${sessionId}`) ?? (entry.kind === "workflow-agent" ? waiterOf.get(`workflow:${entry.workflowId}`) : undefined)
    const waiter = waits === undefined ? undefined : waiters.get(waits)
    if (waits === undefined || waiter === undefined) return
    if (waiter.steps.get(sessionId) === entry.step && !joined) return
    waiter.steps.delete(sessionId)
    if (entry.step !== undefined) waiter.steps.set(sessionId, entry.step)
    schedule(waits, waiter)
  }

  function agentLeft(sessionId: string): void {
    const workflowId = workflowOf.get(sessionId)
    if (workflowId !== undefined) {
      workflowOf.delete(sessionId)
      const agents = agentsOf.get(workflowId)
      agents?.delete(sessionId)
      if (agents?.size === 0) agentsOf.delete(workflowId)
    }
    const waits = waiterOf.get(`session:${sessionId}`) ?? (workflowId === undefined ? undefined : waiterOf.get(`workflow:${workflowId}`))
    const waiter = waits === undefined ? undefined : waiters.get(waits)
    if (waits === undefined || waiter === undefined) return
    if (waiter.steps.delete(sessionId) || workflowId !== undefined) schedule(waits, waiter)
  }

  function changed(sessionId: string): void {
    const entry = sessionStore.get(sessionId)
    if (entry === undefined) return
    if (entry.kind === "chat") chatChanged(sessionId, entry)
    else agentChanged(sessionId, entry)
  }

  const unsubscribe = sessionStore.onChange((sessionIds) => {
    if (sessionIds !== undefined) {
      for (const sessionId of sessionIds) changed(sessionId)
      return
    }
    // A session left the store, which names nobody: every subscriber sweeps.
    const live = new Set(sessionStore.allIds())
    for (const [sessionId, waiter] of waiters) {
      if (!live.has(sessionId)) drop(sessionId, waiter)
      else for (const agent of waiter.steps.keys()) if (!live.has(agent)) agentLeft(agent)
    }
    for (const agent of workflowOf.keys()) if (!live.has(agent)) agentLeft(agent)
    for (const sessionId of live) changed(sessionId)
  }, "wait-activity")
  for (const sessionId of sessionStore.allIds()) changed(sessionId)

  return {
    step: (sessionId) => waiters.get(sessionId)?.step,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    dispose() {
      unsubscribe()
      for (const waiter of waiters.values()) clearTimeout(waiter.timer)
      waiters.clear()
      listeners.clear()
    },
  }
}
