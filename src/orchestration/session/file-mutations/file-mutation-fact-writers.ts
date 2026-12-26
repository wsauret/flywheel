import { uniqueId } from "../../../infra/substrate/facts/unique-id.js"
import { contentEvidence, previewText, type ContentEvidence } from "../../../infra/substrate/runtime-facts/content-evidence.js"
import type { InFlightWrite, StoredFact, InFlightPayload } from "../../../infra/substrate/store/event-store-types.js"
import { MUTATION_DIFF_BOUND } from "../../../infra/substrate/file-mutations/mutation-diff.js"
import { buildMutationFileEvidence, createMutationDiffBudget, undiffedFileEvidence, type MutationDiffBudget, type MutationFileEvidence, type UndiffedPatch } from "../../../infra/substrate/file-mutations/mutation-evidence.js"
import type { StageSessionContentNodes } from "../../../infra/substrate/session-content.js"
import { redactSecretsPrefix } from "../../../infra/redact-secrets.js"
import { parseFileMutationFact, type FileMutationFact, type FileMutationOrigin } from "./file-mutation-facts.js"
import {
  createFileMutationOperationItem,
  operationCellSwap,
  stageFileMutationOperation,
  type FileMutationOperationHeader,
  type FileMutationOperationCell,
  type FileMutationOperationItem,
  type FileMutationOperationEvidence,
  type FileMutationPreparedFact,
  type FilePreconditionProof,
} from "./file-mutation-operation.js"
import type { FileChangeObservationInput } from "./file-mutation-types.js"

export interface FileMutationFactWriter {
  stageSessionContentNodes: StageSessionContentNodes
  record(fact: FileMutationFact, contentRows?: undefined, inFlight?: readonly InFlightWrite[]): Promise<StoredFact | null>
  transaction(fn: () => void): Promise<void>
  swapInFlight(kind: string, key: string, expectedRaw: string | null, payload: InFlightPayload | null): Promise<boolean>
}

/** The in-flight kind a prepared mutation is held under. */
export const FILE_MUTATION_IN_FLIGHT_KIND = "file.mutation"

type FileMutationContent = string | Uint8Array

/** What the settled fact of an unapplied mutation can state. An applied one records its change and evidence instead. */
export type FileMutationOutcome = "not_applied" | "indeterminate"

interface FileMutationOperationState {
  header: FileMutationOperationHeader | null
  readonly items: readonly FileMutationOperationItem[]
}

export interface PreparedFileMutation {
  readonly mutationId: string
  readonly operationId: string
  readonly fact: FileMutationPreparedFact
  readonly state: FileMutationOperationState
  readonly evidence?: MutationFileEvidence
}

export interface FileMutationContext {
  sessionEventWriter?: FileMutationFactWriter
  origin: FileMutationOrigin
  /** The diffs that the tool call can still keep. An operation without one is its whole call. */
  diffBudget?: MutationDiffBudget | undefined
}

type FileChange = Omit<FileChangeObservationInput, "mutationId" | "toolUseId" | "modelRequestId" | "parentToolUseId">

export interface FileMutationPlan {
  readonly conflictMarkers?: boolean
  /** Keeps only the sizes of the change when its diff passes `MUTATION_DIFF_BOUND`, because a program can write far more
   *  than a model. Without it, every diff is kept to its line limit. */
  readonly boundedDiff?: boolean
  readonly change: FileChange
  /** The digests of the change's contents, when the caller already has them. */
  readonly sha256?: { readonly before?: string; readonly after?: string } | undefined
  readonly evidence: FileMutationOperationEvidence
}

/** Durably records the complete ordered recovery plan before any item publishes bytes. */
export async function prepareFileMutationOperation(
  context: FileMutationContext,
  plans: readonly FileMutationPlan[],
): Promise<readonly PreparedFileMutation[]> {
  if (plans.length === 0) throw new Error("File mutation operation has no items")
  const operationId = context.origin.kind === "tool_call" ? context.origin.toolUseId : uniqueId()
  const facts = plans.map((plan) => preparedFact(uniqueId(), operationId, {
    ...plan, change: { ...plan.change, beforeContent: plan.evidence.beforeSnapshot?.content ?? null },
  }, context.origin))
  const writer = context.sessionEventWriter
  const stage = writer?.stageSessionContentNodes.bind(writer)
  const budget = context.diffBudget ?? createMutationDiffBudget()
  const evidence: (MutationFileEvidence | undefined)[] = []
  for (const [index, fact] of facts.entries()) {
    // SAFETY: facts maps plans without filtering.
    const plan = plans[index]!
    evidence.push(stage ? await prepareEvidence(fact, plan, stage, budget) : undefined)
  }
  const cell = {
    operationId,
    cursor: 0,
    items: facts.map((fact, index) => {
      // SAFETY: facts maps plans without filtering, so both arrays have the same dense indexes.
      const plan = plans[index]!
      return { ...createFileMutationOperationItem(fact, plan.evidence), ...(evidence[index] ? { candidateEvidence: evidence[index] } : {}) }
    }),
  } satisfies FileMutationOperationCell
  const header = stage ? await stageFileMutationOperation(cell, stage) : null
  const state: FileMutationOperationState = { items: cell.items, header }
  if (context.sessionEventWriter && !await context.sessionEventWriter.swapInFlight(FILE_MUTATION_IN_FLIGHT_KIND, operationId, null, header)) {
    throw new Error("File mutation operation changed before preparation")
  }
  return facts.map((fact, index) => ({ mutationId: fact.payload.mutationId, operationId, fact, state, ...(evidence[index] ? { evidence: evidence[index] } : {}) }))
}

async function prepareEvidence(fact: FileMutationPreparedFact, plan: FileMutationPlan, stage: StageSessionContentNodes, budget: MutationDiffBudget): Promise<MutationFileEvidence> {
  const payload = fact.payload
  const undiffed = (patch: UndiffedPatch): MutationFileEvidence => undiffedFileEvidence({
    mutationId: payload.mutationId, path: payload.path, displayPath: payload.displayPath,
    before: payload.before && { bytes: payload.before.bytes, sha256: payload.before.sha256 },
    after: payload.after && { bytes: payload.after.bytes, sha256: payload.after.sha256 },
    patch, conflictMarkers: plan.conflictMarkers ?? false,
  })
  if (exceedsDiffBound(plan)) return undiffed({ kind: "omitted", reason: "target_over_bound" })
  if (budget.diffs === 0) return undiffed({ kind: "omitted", reason: "call_over_budget" })
  let before: string | null
  let after: string | null
  try {
    before = plan.evidence.beforeSnapshot === null ? null : mutationText(plan.evidence.beforeSnapshot.content)
    after = plan.change.afterContent === null ? null : mutationText(plan.change.afterContent)
  } catch {
    // Binary Bash publications have exact identities but cannot supply a UTF-8 inverse.
    return undiffed({ kind: "unavailable" })
  }
  return await buildMutationFileEvidence({
    mutationId: payload.mutationId, path: payload.path, displayPath: payload.displayPath,
    conflictMarkers: plan.conflictMarkers ?? false, bounded: plan.boundedDiff ?? false,
    before: before === null ? { kind: "absent" } : { kind: "text", text: before },
    after: after === null ? { kind: "absent" } : { kind: "text", text: after },
  }, stage, budget) ?? undiffed({ kind: "unavailable" })
}

/** Atomically records captured endpoint access and retires the cell after verified publication.
 * `after` is the actual readback proof, or verified absence after deletion, never planned metadata. */
export async function settleFileMutation(
  context: Pick<FileMutationContext, "sessionEventWriter">,
  prepared: PreparedFileMutation,
  after: FilePreconditionProof,
): Promise<void> {
  if (!context.sessionEventWriter) return
  const writer = context.sessionEventWriter
  const evidence = prepared.evidence
  if (!evidence) throw new Error("File mutation has no staged evidence")
  const expected = evidence.after
  if (expected === null ? after.kind !== "absent" : after.kind !== "file" || after.bytes !== expected.bytes || after.sha256 !== expected.sha256) {
    throw new Error("File mutation readback does not match staged evidence")
  }
  const operation = prepared.state.header
  if (!operation) throw new Error(`File mutation operation is not active (${prepared.fact.payload.displayPath})`)
  const current = prepared.state.items[operation.cursor]
  if (current?.evidence.mutationId !== prepared.mutationId) {
    throw new Error(`File mutation settlement is out of order (${prepared.fact.payload.displayPath})`)
  }
  const nextCursor = operation.cursor + 1
  const next = nextCursor === operation.plan.entries ? null : { ...operation, cursor: nextCursor }
  const transition: readonly InFlightWrite[] = [operationCellSwap(prepared.operationId, JSON.stringify(operation), next)]
  const { payload } = prepared.fact
  let transactionRan = false
  await writer.transaction(() => {
    transactionRan = true
    void writer.record(parseFileMutationFact({
      type: "file.changed", version: 4, actor: "flywheel",
      payload: {
        ...payload,
        beforeAccess: current.precondition.kind === "absent" ? null : current.precondition.access,
        afterAccess: after.kind === "absent" ? null : after.access,
      },
    }))
    void writer.record(parseFileMutationFact({
      type: "file.artifact.recorded", version: 4, actor: "flywheel",
      payload: {
        mutationId: payload.mutationId, artifactId: `mutation:${payload.mutationId}`,
        ownerKind: payload.origin.kind === "user_undo" ? "runtime" : "tool_call", ownerId: payload.operationId,
        artifactKind: "mutation_diff", path: payload.path, evidence,
      },
    }), undefined, transition)
  })
  if (!transactionRan) throw new Error(`File mutation settlement was not stored (${prepared.fact.payload.displayPath})`)
  prepared.state.header = next
}

/** Atomically records a proven refusal. `operation` retires the current item plus untouched suffix;
 * `item` retires the current item alone and moves the cell to the next item, which still publishes. */
export async function retireFileMutationNotApplied(
  context: Pick<FileMutationContext, "sessionEventWriter">,
  prepared: PreparedFileMutation,
  scope: "operation" | "item" = "operation",
): Promise<void> {
  if (!context.sessionEventWriter) return
  const writer = context.sessionEventWriter
  const operation = prepared.state.header
  if (!operation) throw new Error(`File mutation operation is not active (${prepared.fact.payload.displayPath})`)
  const current = prepared.state.items[operation.cursor]
  if (current?.evidence.mutationId !== prepared.mutationId) {
    throw new Error(`File mutation settlement is out of order (${prepared.fact.payload.displayPath})`)
  }
  const nextCursor = operation.cursor + 1
  const next = scope === "operation" || nextCursor === operation.plan.entries ? null : { ...operation, cursor: nextCursor }
  const transition: readonly InFlightWrite[] = [operationCellSwap(prepared.operationId, JSON.stringify(operation), next)]
  let transactionRan = false
  await writer.transaction(() => {
    transactionRan = true
    void writer.record(fileMutationSettledFact(prepared.mutationId, "not_applied"), undefined, transition)
  })
  if (!transactionRan) throw new Error(`File mutation refusal was not stored (${prepared.fact.payload.displayPath})`)
  prepared.state.header = next
}

export function fileMutationSettledFact(mutationId: string, outcome: FileMutationOutcome): FileMutationFact {
  return {
    type: "file.mutation.settled",
    version: 1,
    actor: "flywheel",
    payload: { mutationId, outcome },
  }
}

function preparedFact(
  mutationId: string,
  operationId: string,
  plan: FileMutationPlan,
  origin: FileMutationOrigin,
): FileMutationPreparedFact {
  const { change, sha256 } = plan
  const preview = !exceedsDiffBound(plan)
  const before = change.beforeContent === null ? null : contentPolicy(change.beforeContent, preview, sha256?.before)
  const after = change.afterContent === null ? null : contentPolicy(change.afterContent, preview, sha256?.after)
  const fact: FileMutationPreparedFact = {
    type: "file.mutation.prepared",
    version: 2,
    actor: "flywheel",
    payload: {
      mutationId,
      path: change.path,
      displayPath: change.displayPath,
      changeKind: change.changeKind,
      before,
      after,
      operationId,
      origin,
    },
  }
  parseFileMutationFact(fact)
  return fact
}

function mutationText(content: FileMutationContent): string {
  return typeof content === "string" ? content : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content)
}

const contentBytes = (content: FileMutationContent | null): number => content === null ? 0 : Buffer.byteLength(content)

/** Whether a bounded change is too large to decode and compare. The sizes decide before any of that work. */
function exceedsDiffBound({ boundedDiff, change, evidence }: FileMutationPlan): boolean {
  return boundedDiff === true && contentBytes(evidence.beforeSnapshot?.content ?? null) + contentBytes(change.afterContent) > MUTATION_DIFF_BOUND.bytes
}

function contentPolicy(content: FileMutationContent, preview: boolean, sha256: string | undefined): ContentEvidence {
  const evidence = sha256 === undefined ? contentEvidence(content) : { bytes: contentBytes(content), sha256 }
  if (!preview) return { ...evidence, preview: "" }
  let text: string
  try {
    text = mutationText(content)
  } catch {
    return { ...evidence, preview: "" }
  }
  return { ...evidence, preview: redactedPreview(text) }
}

/** The characters of a file the first preview attempt redacts. Most files settle their preview within it. */
const PREVIEW_PREFIX_LENGTH = 4096

/** The preview of the redacted text with each whitespace run collapsed to one
 *  space, read from the shortest doubling prefix that settles it, so a file
 *  of megabytes is not redacted and scanned whole for 240 characters. A
 *  redacted prefix is the start of the whole redaction, so it collapses to the
 *  start of the collapsed whole. A prefix that previewText cuts is longer than
 *  the preview, so the preview is the same as the preview of the whole text. */
function redactedPreview(text: string): string {
  for (let length = PREVIEW_PREFIX_LENGTH; ; length *= 2) {
    const prefix = redactSecretsPrefix(text, length)
    const collapsed = prefix.text.replace(/\s+/g, " ").trim()
    const preview = previewText(collapsed)
    if (prefix.whole || preview !== collapsed) return preview
  }
}

