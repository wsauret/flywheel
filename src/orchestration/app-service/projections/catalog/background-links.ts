import { HashMap } from "effect"
import type { AsyncEventStateReadSurface, StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import type { BackgroundLinks } from "../../../../protocol/session/background-index-protocol-types.js"
import type { ChildSessionWork } from "../../../module-contract/module-seams.js"
import { pinConversationLinks, readConversationLinks, type ConversationLinks } from "./pull-requests.js"
import { decodeSessionMetadataFactForReplay } from "../../../session/metadata/session-metadata-facts.js"
import { installedChildSessionHistory } from "../../../session/control/module-session-operations.js"
import { sessionParentage } from "../../../session/metadata/catalog/session-parentage.js"
import { workflowMembershipProjection } from "../../../session/metadata/workflow-membership.js"

interface Member {
  readonly workflow: string | undefined
  readonly conversationId: string
  release?: () => void
  windows: ChildSessionWork["publicationWindows"]
  history?: ConversationLinks
  readonly accepted: Map<string, ConversationLinks["reports"][number]>
  reportIndex: number
  windowIndex: number
}

/** Follows the same membership as the work tree, without delaying its rows on history reads. */
export function createBackgroundLinks(reader: AsyncEventStateReadSurface, current: () => boolean, publish: (links: BackgroundLinks) => void, onFailure: (error: unknown, subject?: { conversationId: string } | { workflowId: string }) => void) {
  const members = new Map<string, Member>()
  const workflows = new Map<string, Set<string>>()
  const dirty = new Set<string>()
  const pendingWorkflows = new Set<string>()
  const pendingRuns = new Set<string>()
  const failed = new Set<string>()
  const failedWorkflows = new Set<string>()
  const linked = new Set<Member>()
  let changed = false
  let running = false
  let snapshot: BackgroundLinks = {}

  // Windows close in store order. Successful tool results arrive in the
  // same order, but either read can finish first. Keep both cursors at the
  // unmatched tails so a later link does not rejoin old assignments.
  function matchReports(member: Member) {
    const reports = member.history?.reports
    if (!reports) return
    for (;;) {
      const report = reports[member.reportIndex]
      const window = member.windows[member.windowIndex]
      if (!report || !window) break
      if (report.acceptedAt >= window.end) {
        member.windowIndex++
        continue
      }
      member.reportIndex++
      if (report.position <= window.start) continue
      member.accepted.set(report.row.url, report)
      linked.add(member)
      changed = true
    }
  }

  function add(sessionId: string, conversationId: string, windows: Member["windows"] = [], workflow?: string) {
    const known = members.get(sessionId)
    if (known) {
      if (windows.length > known.windows.length) {
        known.windows = windows
        matchReports(known)
      }
      return
    }
    if (workflow) workflows.get(workflow)?.add(sessionId)
    members.set(sessionId, { conversationId, windows, workflow, accepted: new Map(), reportIndex: 0, windowIndex: 0 })
    dirty.add(sessionId)
  }

  function remove(sessionId: string) {
    const member = members.get(sessionId)
    member?.release?.()
    if (member && linked.delete(member)) changed = true
    members.delete(sessionId)
    pendingRuns.delete(sessionId)
    dirty.delete(sessionId)
    if (failed.delete(sessionId)) changed = true
  }

  function collect(): BackgroundLinks {
    const entries = [...linked].flatMap(({ history, accepted }) => history ? [
      ...HashMap.values(history.opened),
      ...history.openedInStored.flat(),
      ...accepted.values(),
    ] : []).sort((a, b) => b.position - a.position || b.entry - a.entry || a.part - b.part || a.ordinal - b.ordinal)
    const rows = new Map<string, (typeof entries)[number]["row"]>()
    for (const { row } of entries) if (!rows.has(row.url)) rows.set(row.url, row)
    return { pullRequests: [...rows.values()] }
  }

  function failWorkflow(workflowId: string, error: unknown) {
    if (!workflows.has(workflowId) || failedWorkflows.has(workflowId)) return
    failedWorkflows.add(workflowId)
    onFailure(error, { workflowId })
  }

  // Workflow members and their descendants contribute links, but never work rows.
  async function discoverWorkflows() {
    const batch = [...pendingWorkflows]
    pendingWorkflows.clear()
    try {
      await discoverMembers(batch)
      for (const id of batch) failedWorkflows.delete(id)
    } catch (error) {
      for (const id of batch) failWorkflow(id, error)
    }
  }

  async function discoverMembers(batch: readonly string[]) {
    const membership = await workflowMembershipProjection(reader).replay()
    const roots = new Set<string>()
    for (const id of batch) {
      if (!workflows.has(id)) continue
      for (const agent of membership.members.get(id) ?? []) {
        add(agent.sessionId, agent.conversationId, [], id)
        roots.add(agent.sessionId)
      }
    }
    if (!roots.size) return
    const reached = await sessionParentage(reader).descendants(roots)
    // Descendants are in parent-first order. The ledger supplies their
    // conversation and publication windows in the same batch read.
    let rejection: PromiseRejectedResult | undefined
    const descendants = [...reached].filter((id) => !roots.has(id))
    for (let i = 0; i < descendants.length && current(); i += 32) {
      const ids = descendants.slice(i, i + 32)
      const work = await installedChildSessionHistory().readWorkOfEach(reader, ids)
      for (const id of ids) {
        // SAFETY: readWorkOfEach returns one outcome per requested child.
        const result = work.get(id)!
        if (result.status === "rejected") {
          rejection ??= result
          continue
        }
        const run = result.value.runs.at(-1)
        const workflow = run && members.get(run.parentSessionId)?.workflow
        if (run && workflow) add(id, run.conversationId, result.value.publicationWindows, workflow)
      }
    }
    if (rejection) throw rejection.reason
  }
  const hasWork = () => dirty.size || pendingWorkflows.size || pendingRuns.size || changed

  async function advance() {
    while (current() && hasWork()) {
      for (const id of pendingRuns) {
        pendingRuns.delete(id)
        const member = members.get(id)
        if (!member?.workflow) continue
        try {
          const work = await installedChildSessionHistory().readWorkOfEach(reader, [id])
          if (members.get(id) !== member) continue
          // SAFETY: readWorkOfEach returns one outcome per requested child.
          const result = work.get(id)!
          if (result.status === "fulfilled") add(id, member.conversationId, result.value.publicationWindows)
          else failWorkflow(member.workflow, result.reason)
        } catch (error) {
          failWorkflow(member.workflow, error)
        }
      }
      if (pendingWorkflows.size) await discoverWorkflows()
      if (!current()) break
      const group = new Map<string, Member>()
      for (const id of dirty) {
        // SAFETY: removing a member also removes its dirty mark.
        const member = members.get(id)!
        member.release ??= pinConversationLinks(reader, member.conversationId)
        dirty.delete(id)
        group.set(id, member)
        if (group.size === 32) break
      }
      if (group.size) {
        const outcomes = await readConversationLinks(reader, [...group.values()].map((member) => member.conversationId))
        let index = 0
        for (const [id, member] of group) {
          // SAFETY: readConversationLinks preserves the group order and length.
          const result = outcomes[index++]!
          if (members.get(id) !== member) continue
          if (result.status === "rejected") {
            member.release?.()
            delete member.release
            if (!failed.has(id)) onFailure(result.reason, { conversationId: member.conversationId })
            failed.add(id)
            continue
          }
          failed.delete(id)
          const next = result.value
          const { history } = member
          if (history ? history.opened !== next.opened || history.openedInStored !== next.openedInStored : HashMap.size(next.opened) + next.openedInStored.length) {
            linked.add(member)
            changed = true
          }
          member.history = next
          matchReports(member)
        }
      }
      const error = failed.size + failedWorkflows.size > 0
      if (dirty.size || pendingWorkflows.size || pendingRuns.size) continue
      if (!snapshot.pullRequests || changed || error !== Boolean(snapshot.pullRequestsFailed)) {
        changed = false
        const next = { ...collect(), ...error ? { pullRequestsFailed: true as const } : {} }
        if (current() && !Bun.deepEquals(snapshot, next)) {
          snapshot = next
          publish(snapshot)
        }
      }
    }
    running = false
  }

  function flush() {
    if (running || !hasWork()) return
    running = true
    void advance().catch((error: unknown) => {
      running = false
      onFailure(error)
    })
  }

  return {
    add, remove, flush,
    dispose() {
      for (const member of members.values()) member.release?.()
      members.clear()
      dirty.clear()
    },
    workflow(id: string) {
      if (workflows.has(id)) return
      workflows.set(id, new Set())
      pendingWorkflows.add(id)
    },
    removeWorkflow(id: string) {
      for (const member of workflows.get(id) ?? []) remove(member)
      workflows.delete(id)
      pendingWorkflows.delete(id)
      if (failedWorkflows.delete(id)) changed = true
    },
    stored(event: StoredFact, childRun: boolean) {
      if (event.type === "chat.entries.appended" && members.has(event.sessionId)) dirty.add(event.sessionId)
      else if (childRun && members.get(event.sessionId)?.workflow) pendingRuns.add(event.sessionId)
      else if (event.type === "session.created" && workflows.size) {
        const fact = decodeSessionMetadataFactForReplay(event)
        if (fact?.type !== "session.created" || fact.payload.kind === "chat") return
        const workflow = fact.payload.kind === "workflow-agent" ? fact.payload.workflowMembership.workflowId
          : members.get(fact.payload.launchedFrom.parentSessionId)?.workflow
        if (!workflow || !workflows.has(workflow)) return
        add(event.sessionId, fact.payload.conversationId, [], workflow)
      } else if (event.type === "session.deleted") remove(event.sessionId)
      else return
      flush()
    },
    snapshot() {
      if (snapshot.pullRequestsFailed) {
        for (const id of failed) dirty.add(id)
        for (const id of failedWorkflows) pendingWorkflows.add(id)
        flush()
      }
      return snapshot
    },
  }
}
