import { formatElapsed } from "../../../../../protocol/client/format.js"
import type { ChildSessionTarget, ModuleChildSession } from "../../../../module-contract/module-seams.js"
import { readPendingTurnEnd } from "../../../../session/control/chat-session-run-evidence.js"
import { parentMayContinue, PERSON_INTERRUPT_REFUSAL, subagentRunCut, type ChildCut } from "../../../../session/control/child-continuation.js"
import { SUBAGENT_CANCELED_REFUSAL } from "../../../../session/control/messaging/child-session-run-evidence.js"
import { liveChildRun } from "../../../../session/control/live-session-control.js"
import { readSubagentRuns } from "../../history/subagent-run-projection.js"
import { subagentContinuationService } from "./continuation-service.js"
import { stopSubagentSession } from "./direct-child-control.js"
import { waitWithin } from "../../../../session/control/resume-deadline.js"

/** The latest cut of a subagent. A live run that works has none. A live run
 *  that an interrupt cut has that interrupt, also before its save: a parent's
 *  Resume in that time must meet a person's interrupt (ARCH-SESSIONS-019). */
async function subagentCut({ sessionId, session, reader, projectionReader }: ChildSessionTarget): Promise<ChildCut | undefined> {
  const live = liveChildRun(reader, sessionId)
  if (live) return live.child.interruptedBy === undefined ? undefined : { kind: "interrupt", by: live.child.interruptedBy }
  const run = (await readSubagentRuns(projectionReader, sessionId)).at(-1)
  if (!run) return undefined
  const cutByInterrupt = run.status === "paused" || run.status === "interrupted" || (run.status === "created" && session.lifecycleState === "inactive")
  const recorded = cutByInterrupt ? await readPendingTurnEnd(projectionReader, run.conversationId) : undefined
  return subagentRunCut(run, recorded)
}

/** A subagent's progress as its parent reads it: its attempt, then the
 *  operations and tokens its card shows. A running child reads its live
 *  counters; a child that does not run reads the figures its runs recorded. */
async function subagentProgress({ sessionId, reader, projectionReader }: ChildSessionTarget): Promise<readonly string[]> {
  const runs = await readSubagentRuns(projectionReader, sessionId)
  const live = liveChildRun(reader, sessionId)?.child.progress()
  const recorded = runs.filter((run) => run.toolUses !== undefined || run.totalTokens !== undefined)
  const figures = live ?? (recorded.length > 0 ? {
    toolUses: recorded.reduce((sum, run) => sum + (run.toolUses ?? 0), 0),
    totalTokens: recorded.reduce((sum, run) => sum + (run.totalTokens ?? 0), 0),
  } : undefined)
  return [[
    `progress: attempt ${Math.max(1, runs.length)}`,
    ...(figures ? [`${figures.toolUses} tool uses`, `${figures.totalTokens} tokens`] : []),
    ...(live ? [`running for ${formatElapsed(Math.max(0, Date.now() - live.startedAtMs))}`] : []),
  ].join(", ")]
}

/** The subagents module's owner of its children: the Cancel of a person or
 *  of the parent agent, the parent agent's Resume, and the reads of its cut
 *  and progress. */
export const subagentChildSession: ModuleChildSession = {
  kind: "subagent",
  async stop(input) {
    if (input.session.kind !== "subagent") throw new Error("Subagent Stop requires a subagent session")
    return stopSubagentSession({
      eventStore: input.reader, projectionReader: input.projectionReader, writer: input.writer, projectRoot: input.projectRoot,
      childSessionId: input.sessionId, parentSessionId: input.session.launchedFrom.parentSessionId,
      deliverNotification: input.deliverNotification, by: input.by, inactive: input.session.lifecycleState === "inactive",
    })
  },
  async resume(input) {
    const cut = await waitWithin(input.window, "the child's saved state", subagentCut(input))
    if (cut?.kind === "cancel") return { ok: false, error: SUBAGENT_CANCELED_REFUSAL }
    if (cut && !parentMayContinue(cut)) return { ok: false, error: PERSON_INTERRUPT_REFUSAL }
    const continuation = input.modules.get(subagentContinuationService)
    if (!continuation) return { ok: false, error: "Subagent execution is unavailable" }
    const result = await continuation.resume(input.sessionId, {
      ...(input.assignment ? { assignment: input.assignment } : {}),
      ...(input.turnBudget === undefined ? {} : { turnBudget: input.turnBudget }), ...(input.window ? { window: input.window } : {}),
    })
    return result.outcome === "ok" ? { ok: true } : { ok: false, error: result.content }
  },
  cut: subagentCut,
  progress: subagentProgress,
}
