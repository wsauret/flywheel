import type { ChildSessionRow, SessionCatalogRow, SessionRow, SessionDiffStats, WorkflowDefinitionDrift } from "../../../protocol/runtime/app-service-types.js"
import type { DurableSessionCatalogRow, SessionLaunchedFrom } from "../metadata/catalog/session-catalog-types.js"
import type { Session } from "../metadata/schemas.js"
import { subagentRunOutcome, subagentSessionActions, subagentStoppedBy, type ChildSessionRunEvidence } from "./messaging/child-session-run-evidence.js"
import { chatSessionActions, workflowSessionActions, workflowToolCall, type ChildCall } from "./chat-session-run-evidence.js"
import type { ChatTurnEnd } from "../conversation/turn-end-record.js"
import type { WorkflowView } from "../../../workflows/view/types.js"
import type { SessionNotice } from "../../../infra/substrate/events/session-notice.js"

/** The durable evidence a row's admitted actions read: a child's run, a
 *  chat's turn end, or the turn end of a workflow's current agent. A catalog
 *  listing passes none; a detail read passes the one its session's kind
 *  needs. */
export interface SessionActionEvidence {
  /** The notice of a capacity wait the session owes and no run of it shows
   *  live, derived from its durable row, from the detail read (PI-MODEL-063). */
  readonly capacityNotice?: SessionNotice
  readonly memberActive?: boolean
  readonly workflowMessage?: boolean
  readonly workflowExecutable?: boolean
  /** Whether a workflow whose control cannot execute can run again from its
   *  recorded request, from the detail read. */
  readonly workflowRestartable?: boolean
  /** Whether a Resume runs a failed workflow's failed agents again, from the detail read. */
  readonly workflowRetriesFailedAgents?: boolean
  /** Whether an interrupt holds a workflow's agents that have not started, from the detail read. */
  readonly workflowStartsHeld?: boolean
  /** The drift rejection that still holds for a workflow, from the detail read. */
  readonly workflowDefinitionDrift?: WorkflowDefinitionDrift
  readonly childRun?: ChildSessionRunEvidence
  readonly chatTurnEnd?: ChatTurnEnd
  /** A workflow's committed control state, for a durable row listed without it. */
  readonly workflowState?: WorkflowView["status"]
  /** The turn end of the conversation of a workflow's current agent. */
  readonly stepTurnEnd?: ChatTurnEnd
  /** A workflow's launching call, read from its parent chat; absent when
   *  unread. */
  readonly childCall?: ChildCall
  /** Whether saved work continues after an exit cut or at its capacity
   *  deadline. The row shows it as working and offers Interrupt, not Resume
   *  (PI-INTERACTION-102). */
  readonly continuationOwed?: boolean
}

/** The parent a session answers to, read from its launch: the parent session
 *  and, when the launch names one, the tool call Stop terminates. A chat has
 *  none: its `launchedFrom` names the chat it was forked from, which is
 *  ancestry and not a parent (ARCH-SESSIONS-013). */
export function parentIdentity({ kind, launchedFrom }: { readonly kind: Session["kind"]; readonly launchedFrom?: SessionLaunchedFrom }): Pick<SessionRow, "parentSessionId" | "parentToolUseId"> {
  if (kind === "chat" || launchedFrom === undefined) return {}
  return {
    parentSessionId: launchedFrom.parentSessionId,
    ...(launchedFrom.toolUseId !== undefined ? { parentToolUseId: launchedFrom.toolUseId } : {}),
  }
}

type DistributiveOmit<T, Key extends PropertyKey> = T extends unknown ? Omit<T, Key & keyof T> : never
type CatalogTotalKey = "totalsLoading" | "totalsUpdating" | "totalCost" | "totalBilledCost" | "priceUnavailable" | "totalTokens" | "contextPercent" | "contextPromptTokens" | "compactionTriggerTokens" | "durationMs" | "diffStats"
interface CatalogTotalsDraft {
  readonly totalsUpdating?: true
  readonly totalCost?: number
  readonly totalBilledCost?: number
  readonly priceUnavailable?: boolean
  readonly totalTokens?: number
  readonly contextPercent?: number
  readonly contextPromptTokens?: number
  readonly compactionTriggerTokens?: number
  readonly durationMs?: number
  readonly diffStats?: SessionDiffStats
}
type CatalogRowDraft = DistributiveOmit<SessionRow, CatalogTotalKey> & CatalogTotalsDraft
type CatalogRowPresentation = DistributiveOmit<CatalogRowDraft, "executionCwd">
type CatalogTotals = Pick<Extract<SessionRow, { readonly totalsLoading: false }>, "totalsUpdating" | "totalCost" | "totalBilledCost" | "priceUnavailable" | "totalTokens" | "contextPercent" | "contextPromptTokens" | "compactionTriggerTokens" | "durationMs" | "diffStats">

/** Project durable metadata without inventing runtime activity or uncomputed
 *  statistics. Admitted actions come from durable evidence: a caller that
 *  serves one session's detail reads it, and one that lists the catalog
 *  passes none, so a listed chat admits no Resume until its detail is read. */
export function projectSessionCatalogRow(session: DurableSessionCatalogRow & { kind: "workflow" }, evidence?: SessionActionEvidence): Extract<ChildSessionRow, { kind: "workflow" }>
export function projectSessionCatalogRow(session: DurableSessionCatalogRow & { kind: "chat" }, evidence?: SessionActionEvidence): Extract<SessionRow, { kind: "chat" }>
export function projectSessionCatalogRow(session: DurableSessionCatalogRow & { kind: "subagent" }, evidence?: SessionActionEvidence): Extract<SessionRow, { kind: "subagent" }>
export function projectSessionCatalogRow(session: DurableSessionCatalogRow & { kind: "workflow-agent" }, evidence?: SessionActionEvidence): Extract<SessionRow, { kind: "workflow-agent" }>
export function projectSessionCatalogRow(session: DurableSessionCatalogRow, evidence?: SessionActionEvidence): SessionRow
export function projectSessionCatalogRow(session: DurableSessionCatalogRow, evidence: SessionActionEvidence = {}): SessionRow {
  const common = {
    id: session.id,
    title: session.label || session.name || session.id,
    lifecycleState: session.lifecycleState,
    notices: evidence.capacityNotice ? [evidence.capacityNotice] : [],
    lastUpdated: session.lastUpdated,
    activity: "absent" as const,
    ...(session.degraded ? { degraded: true as const, unavailableFields: session.unavailableFields ?? [] } : {}),
    ...(session.shortLabel ? { shortTitle: session.shortLabel } : {}),
  }
  const stoppedBy = session.kind === "subagent" ? subagentStoppedBy(evidence.childRun) : evidence.childCall?.stoppedBy
  const stopped = stoppedBy !== undefined ? { stoppedBy } : {}
  const presentation: CatalogRowPresentation = session.kind === "subagent"
    ? {
      ...common,
      kind: "subagent",
      inputMode: { kind: "message" },
      admittedActions: subagentSessionActions(session.lifecycleState, evidence.childRun, evidence.continuationOwed),
      ...subagentRunOutcome(evidence.childRun),
      ...stopped,
    }
    : session.kind === "workflow-agent"
      ? { ...common, kind: "workflow-agent", inputMode: { kind: "message" }, workflowMembership: session.workflowMembership, admittedActions: evidence.memberActive ? ["session.send", ...chatSessionActions("workflow-agent", session.lifecycleState, evidence.chatTurnEnd, evidence.continuationOwed)] : ["session.delete"] }
      : { ...common, kind: "chat", inputMode: { kind: "chat" }, admittedActions: chatSessionActions("chat", session.lifecycleState, evidence.chatTurnEnd, evidence.continuationOwed) }
  return mergeListMetadata(presentation, session)
}

/** The workflow evidence one row's admission reads. */
export function workflowActionEvidence(toolUseId: string | undefined, evidence: SessionActionEvidence): Parameters<typeof workflowSessionActions>[2] {
  const toolCall = workflowToolCall(toolUseId, evidence.childCall)
  return {
    ...(evidence.workflowMessage !== undefined ? { message: evidence.workflowMessage } : {}),
    ...(evidence.workflowExecutable !== undefined ? { executable: evidence.workflowExecutable } : {}),
    ...(evidence.workflowRetriesFailedAgents === true ? { retriesFailedAgents: true } : {}),
    ...(evidence.workflowStartsHeld === true ? { startsHeld: true } : {}),
    ...(evidence.workflowRestartable === true ? { restartable: true } : {}),
    ...(evidence.stepTurnEnd ? { stepTurnEnd: evidence.stepTurnEnd } : {}),
    ...(toolCall ? { toolCall } : {}),
    ...(evidence.continuationOwed ? { continuationOwed: true } : {}),
  }
}

/** Combine process-local presentation fields with durable metadata. Totals are
 * all present or all absent; a partial historical read becomes loading. */
export function mergeListMetadata(row: CatalogRowPresentation, metadata: DurableSessionCatalogRow): SessionRow {
  const diffStats = row.diffStats ?? metadata.diffStats
  // The optional fields are gathered into typed objects before the spread:
  // spreading a dozen conditional objects over a row union makes the compiler
  // enumerate every combination.
  const identity: Pick<SessionRow, "lastUpdated" | "executionCwd" | "createdAt" | "parentSessionId" | "parentToolUseId" | "childSessionIds"> = {
    lastUpdated: metadata.lastUpdated,
    executionCwd: metadata.executionCwd,
    ...(metadata.createdAt !== undefined ? { createdAt: metadata.createdAt } : {}),
    ...parentIdentity(metadata),
    ...(metadata.childSessionIds !== undefined ? { childSessionIds: metadata.childSessionIds } : {}),
  }
  const totals: CatalogTotalsDraft = {
    ...((row.totalsUpdating ?? metadata.totalsUpdating) ? { totalsUpdating: true } : {}),
    ...statField("totalCost", row.totalCost ?? metadata.totalCost),
    ...statField("totalBilledCost", row.totalBilledCost ?? metadata.totalBilledCost),
    ...((metadata.priceUnavailable ?? row.priceUnavailable) !== undefined ? { priceUnavailable: metadata.priceUnavailable ?? row.priceUnavailable } : {}),
    ...statField("totalTokens", row.totalTokens ?? metadata.totalTokens),
    ...statField("contextPercent", row.contextPercent ?? metadata.contextPercent),
    ...statField("contextPromptTokens", row.contextPromptTokens ?? metadata.contextPromptTokens),
    ...statField("compactionTriggerTokens", row.compactionTriggerTokens ?? metadata.compactionTriggerTokens),
    ...statField("durationMs", row.durationMs ?? metadata.durationMs),
    ...(diffStats ? { diffStats } : {}),
  }
  return completeCatalogRow({ ...row, ...identity, ...totals })
}

/** Applies the runtime summary as one complete total replacement while keeping
 * the foreground row's fresher activity and metadata. */
export function replaceCatalogTotals<Row extends SessionRow>(
  row: Row,
  summary: { readonly totalsLoading: true } | { readonly totalsLoading: false; readonly row: CatalogTotals },
): Row {
  if (summary.totalsLoading) return loadingCatalogRow(row)
  return readyCatalogRow(row, summary.row)
}

type TotalsReading = { readonly totalsLoading: true } | { readonly totalsLoading: false; readonly totalsUpdating?: true }

/** Whether a new reading of a session's totals replaces the one that the
 *  runtime holds (PI-INTERACTION-237). Every owner in the runtime decides it
 *  here. An exact reading always does. Last known totals only fill a gap, so
 *  a late one never marks what this build already computed exactly, and a
 *  reading that still loads replaces nothing.
 *
 *  A client decides otherwise (`known-totals.ts`): the totals it holds can be
 *  from before a restart, so an updating reading marks them. */
export function replacesTotals(held: TotalsReading, next: TotalsReading): boolean {
  return !next.totalsLoading && (held.totalsLoading || next.totalsUpdating !== true)
}

/** The incoming catalog row, with the held totals unless it replaces them. */
export function holdCatalogTotals(prior: SessionCatalogRow | undefined, next: SessionCatalogRow): SessionCatalogRow {
  return prior === undefined || prior.totalsLoading || replacesTotals(prior, next) ? next : replaceCatalogTotals(next, { totalsLoading: false, row: prior })
}

/** Durable refreshes own metadata, not the executor's newer presentation. */
export function mergeDurableRow(prior: SessionCatalogRow | undefined, next: SessionCatalogRow, paused = false): SessionCatalogRow {
  if (!prior) return next
  return {
    ...holdCatalogTotals(prior, next),
    activity: paused ? "absent" : prior.activity,
    notices: prior.notices,
    ...(!paused && prior.step !== undefined ? { step: prior.step } : {}),
  }
}

/** Drop what the chat did or waited on when its executor clears or replaces it. */
export function withoutStep({ step: _step, ...row }: SessionCatalogRow): SessionCatalogRow {
  return row
}

/** The account's row of a session after the executor answers with its own:
 *  the executor's row carries the live presentation (notices, activity, the
 *  actions its runner admits, and the totals) and the directory a live chat
 *  moved to, which no metadata change reports (ARCH-DIRECTORIES-027), and
 *  `prior` keeps the rest of the durable metadata. An executor that has not
 *  read exact totals yet does not replace the ones already known. */
export function mergeExecutionRow(prior: SessionCatalogRow, execution: SessionCatalogRow): SessionCatalogRow {
  const presentation = {
    ...withoutStep(prior),
    ...(execution.step === undefined ? {} : { step: execution.step }),
    executionCwd: execution.executionCwd,
    notices: execution.notices,
    ...(execution.activity === undefined ? {} : { activity: execution.activity }),
    ...(execution.admittedActions === undefined ? {} : { admittedActions: execution.admittedActions }),
  }
  return holdCatalogTotals(prior, replaceCatalogTotals(presentation, execution.totalsLoading ? { totalsLoading: true } : { totalsLoading: false, row: execution }))
}

/** Completes one catalog row with a whole replacement of its totals. */
function readyCatalogRow<Row extends SessionRow>(
  row: Row,
  totals: CatalogTotals,
): Extract<Row, { readonly totalsLoading: false }> {
  return {
    ...loadingCatalogRow(row),
    totalsLoading: false,
    ...(totals.totalsUpdating ? { totalsUpdating: true } : {}),
    totalCost: totals.totalCost,
    totalBilledCost: totals.totalBilledCost,
    priceUnavailable: totals.priceUnavailable,
    totalTokens: totals.totalTokens,
    contextPercent: totals.contextPercent,
    contextPromptTokens: totals.contextPromptTokens,
    ...(totals.compactionTriggerTokens === undefined ? {} : { compactionTriggerTokens: totals.compactionTriggerTokens }),
    durationMs: totals.durationMs,
    ...(totals.diffStats ? { diffStats: totals.diffStats } : {}),
  }
}

function completeCatalogRow(row: CatalogRowDraft): SessionRow {
  if (row.totalCost === undefined
    || row.totalBilledCost === undefined
    || row.priceUnavailable === undefined
    || row.totalTokens === undefined
    || row.contextPercent === undefined
    || row.contextPromptTokens === undefined
    || row.durationMs === undefined) return loadingCatalogRow(row)
  return {
    ...row,
    totalsLoading: false,
    totalCost: row.totalCost,
    totalBilledCost: row.totalBilledCost,
    priceUnavailable: row.priceUnavailable,
    totalTokens: row.totalTokens,
    contextPercent: row.contextPercent,
    contextPromptTokens: row.contextPromptTokens,
    durationMs: row.durationMs,
    ...(row.diffStats ? { diffStats: row.diffStats } : {}),
  }
}

function loadingCatalogRow<Row extends SessionRow>(row: Row): Extract<Row, { readonly totalsLoading: true }>
function loadingCatalogRow(row: CatalogRowDraft): SessionRow
function loadingCatalogRow(row: CatalogRowDraft | SessionRow): SessionRow {
  const {
    totalsUpdating: _totalsUpdating,
    totalCost: _totalCost,
    totalBilledCost: _totalBilledCost,
    priceUnavailable: _priceUnavailable,
    totalTokens: _totalTokens,
    contextPercent: _contextPercent,
    contextPromptTokens: _contextPromptTokens,
    compactionTriggerTokens: _compactionTriggerTokens,
    durationMs: _durationMs,
    diffStats: _diffStats,
    ...metadata
  } = row
  return { ...metadata, totalsLoading: true }
}

function statField(key: "totalCost" | "totalBilledCost" | "totalTokens" | "contextPercent" | "contextPromptTokens" | "compactionTriggerTokens" | "durationMs", value: number | undefined): CatalogTotalsDraft {
  return value === undefined ? {} : { [key]: value }
}

/** Converts one scoped metadata replay to the metadata-only catalog shape.
 *  The caller resolves the session's `executionCwd`, because an agent of a
 *  workflow reads its workflow's directory through membership. */
export function durableCatalogRowFromSession(id: string, session: Session, executionCwd: string): DurableSessionCatalogRow {
  return {
    id,
    ...(session.name !== undefined ? { name: session.name } : {}),
    label: session.label,
    ...(session.shortLabel !== undefined ? { shortLabel: session.shortLabel } : {}),
    lifecycleState: session.lifecycleState,
    ...(session.kind === "workflow-agent" ? { kind: session.kind, workflowMembership: session.workflowMembership } : { kind: session.kind }),
    command: session.command,
    lastUpdated: session.lastUpdated,
    executionCwd,
    ...(session.createdAt !== undefined ? { createdAt: session.createdAt } : {}),
    ...(session.activatedAt !== undefined ? { activatedAt: session.activatedAt } : {}),
    ...(session.repo !== undefined ? { repo: session.repo } : {}),
    ...(session.branch !== undefined ? { branch: session.branch } : {}),
    conversationId: session.conversationId,
    ...(session.providerConversationId !== undefined ? { providerConversationId: session.providerConversationId } : {}),
    ...(session.launchedFrom !== undefined ? { launchedFrom: session.launchedFrom, parentSessionId: session.launchedFrom.parentSessionId } : {}),
    ...(session.childSessionIds !== undefined ? { childSessionIds: session.childSessionIds } : {}),
  }
}
