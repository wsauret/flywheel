import type { AsyncEventStateReadSurface, StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import type { ActiveInterval, WorkflowControlActivity } from "../../../../workflows/vm/recovery/control-activity.js"
import { readWorkflowControlActivity } from "../../../../workflows/vm/recovery/recovery-fold.js"
import { readEpisodeEvidenceEnd } from "../../../session-store/duration.js"
import { readWorkflowMemberEvidence, type MemberEvidence } from "../../../workflow-host/member-totals.js"
import { workflowMembershipReader } from "../../../session/metadata/workflow-membership.js"

/** The active time of a run and the intervals that it was active in. A phase
 *  counts only its part of these intervals, so a phase's time stops while its
 *  run is interrupted. The open interval of a live run is `streamingStartedAt`
 *  and is not in `activeIntervals`, whose identity holds while no interval
 *  closes or moves. */
export interface WorkflowRunTime {
  readonly durationMs: number
  readonly streamingStartedAt: number | null
  readonly activeIntervals: readonly ActiveInterval[]
}

/** One workflow's closed and cut intervals, measured once for the activity
 *  arrays they came from, and the intervals with the open one that a read
 *  last measured to its evidence. */
interface Measured {
  readonly closed: WorkflowControlActivity["closed"]
  readonly cuts: WorkflowControlActivity["cuts"]
  /** The milliseconds of the cut intervals. */
  readonly cutMs: number
  readonly intervals: readonly ActiveInterval[]
  withOpen?: { readonly start: number; readonly end: number; readonly intervals: readonly ActiveInterval[] }
}

/** What a caller that already holds a run's evidence passes, so that the
 *  reader opens no fold of that one run for it: a reader of many runs
 *  would evict each run's fold past its family's bound and fold it again
 *  from its start. */
export interface WorkflowRunSources {
  readonly activity: WorkflowControlActivity
  /** The newest running-loop evidence of the run's direct members, read
   *  only for an interval that no running clock measures. Without it, the
   *  held member fold answers. */
  readonly memberEvidence?: () => Promise<MemberEvidence | undefined>
}

/** Active time comes only from the run's active intervals, which the shared
 *  recovery owner advances from the transitions it already runs. This reader
 *  measures a workflow's closed intervals again only when one closes or a
 *  cut is added, so a read costs its open interval alone. A crash ends at
 *  the last durable running-loop evidence. */
export function createWorkflowDurationReader(reader: AsyncEventStateReadSurface) {
  // A cut interval is immutable, so each cut reads its members' evidence once.
  const cutEnds = new Map<string, number>()
  const measures = new Map<string, Measured>()
  const members = workflowMembershipReader(reader)
  return async (workflowId: string, live: boolean, sources?: WorkflowRunSources): Promise<WorkflowRunTime> => {
    const activity = sources?.activity ?? await readWorkflowControlActivity(reader, workflowId)
    const known = measures.get(workflowId)
    const measured = known?.closed === activity.closed && known.cuts === activity.cuts ? known : await measure(workflowId, activity)
    measures.set(workflowId, measured)
    const closedMs = activity.closedMs + measured.cutMs
    const { open } = activity
    if (!open || live) return { durationMs: closedMs, streamingStartedAt: live && open ? open.timestamp : null, activeIntervals: measured.intervals }
    // An interval that no running clock measures ends at the newest
    // running-loop evidence after it opened: the workflow's own facts, which
    // the shared owner read, or a member's, which the held member fold keeps.
    const member = await (sources?.memberEvidence?.() ?? readWorkflowMemberEvidence(reader, workflowId))
    const start = open.timestamp
    const end = Math.max(...[open, activity.latest, member].flatMap((evidence) => evidence && evidence.position >= open.position ? [evidence.timestamp] : []))
    if (measured.withOpen?.start !== start || measured.withOpen.end !== end) {
      measured.withOpen = { start, end, intervals: [...measured.intervals, { start, end }] }
    }
    return { durationMs: closedMs + end - start, streamingStartedAt: null, activeIntervals: measured.withOpen.intervals }
  }

  async function measure(workflowId: string, { closed, cuts }: WorkflowControlActivity): Promise<Measured> {
    let cutMs = 0
    const cut: ActiveInterval[] = []
    for (const { opening, beforePosition } of cuts) {
      const length = await cutLength(workflowId, opening, beforePosition)
      cut.push({ start: opening.timestamp, end: opening.timestamp + length })
      cutMs += length
    }
    return { closed, cuts, cutMs, intervals: cut.length === 0 ? closed : [...closed, ...cut] }
  }

  /** A recovery root or a damaged row cuts an interval at a past position.
   *  The cut reads every member once, so this read is not paid per change. */
  async function cutLength(workflowId: string, open: StoredFact, beforePosition: number): Promise<number> {
    const key = `${workflowId}:${open.position}:${beforePosition}`
    const known = cutEnds.get(key)
    if (known !== undefined) return known
    const end = await readEpisodeEvidenceEnd(reader, {
      aggregateId: `workflow:${workflowId}`, sessionIds: (await members.list(workflowId)).map(({ sessionId }) => sessionId),
      afterPosition: open.position, beforePosition,
    })
    const length = Math.max(0, (end ?? open.timestamp) - open.timestamp)
    cutEnds.set(key, length)
    return length
  }
}
