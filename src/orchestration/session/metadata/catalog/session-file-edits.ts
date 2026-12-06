import { CorruptEventRowError, type AsyncEventStateReadSurface, type StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import { hydrateToolContentFact } from "../../../../infra/substrate/store/tool-content-hydration.js"
import { heldProjection } from "../../../../infra/substrate/projection/projection-registry.js"
import { Schema } from "effect"
import { asRecord } from "../../../../infra/guards/record.js"
import { MutationEvidenceSchema } from "../../../../infra/substrate/file-mutations/mutation-evidence-schema.js"
import { readMutationEvidenceFiles, type MutationEvidence } from "../../../../infra/substrate/file-mutations/mutation-evidence.js"
import { createOrderedLane } from "../../../../infra/async/ordered-lane.js"
import { yieldToNextTask } from "../../../../infra/process/task-scheduling.js"
import type { ContentResolver } from "../../../../infra/substrate/runtime-facts/tool-content.js"
import type { FileMutationFact } from "../../file-mutations/file-mutation-facts.js"
import { readChangeFact, resolveRetainedPatch, type RetainedPatch, type RetainedPatchSource } from "./session-change-sources.js"

interface Endpoint { readonly bytes: number; readonly sha256: string }
/** One recorded `file.changed` fact. */
export interface Change {
  /** The workspace position of the fact, which orders the facts of every session. */
  readonly position: number
  readonly mutationId?: string
  readonly toolUseId?: string
  /** The container call of a nested tool call, which is the call its conversation records. */
  readonly parentToolUseId?: string
  readonly displayPath: string
  /** Null when the file did not exist before the change. */
  readonly before: Endpoint | null
  /** Null when the file did not exist after the change. */
  readonly after: Endpoint | null
}
interface FileRow {
  readonly path: string
  /** In workspace position order. */
  readonly changes: Change[]
}

// Per-file settlements own evidence. Literal historical tool results remain readable.
const EDIT_TYPES = ["file.changed", "file.artifact.recorded", "tool.result.recorded", "tool.execution_output.recorded"]

function createSessionFileEdits(reader: AsyncEventStateReadSurface, sessionId: string) {
  const byPath = new Map<string, FileRow>()
  const files: FileRow[] = []
  let gaps = 0
  type DiffSource = { readonly position: number; readonly eventId: string; readonly type: string }
  const runtimeDiffs = new Map<string, DiffSource>()
  const toolDiffs = new Map<string, DiffSource>()

  function addChange(event: StoredFact, fact: Extract<FileMutationFact, { type: "file.changed" }>): void {
    const payload = fact.payload
    const origin = "origin" in payload ? payload.origin : undefined
    const toolUseId = origin?.kind === "tool_call" ? origin.toolUseId : "toolUseId" in payload ? payload.toolUseId : undefined
    const parentToolUseId = origin?.kind === "tool_call" ? origin.parentToolUseId : "parentToolUseId" in payload ? payload.parentToolUseId : undefined
    const change: Change = Object.freeze({
      position: event.position, displayPath: payload.displayPath,
      before: payload.before && { bytes: payload.before.bytes, sha256: payload.before.sha256 },
      after: payload.after && { bytes: payload.after.bytes, sha256: payload.after.sha256 },
      ...("mutationId" in payload ? { mutationId: payload.mutationId } : {}),
      ...(toolUseId !== undefined ? { toolUseId } : {}),
      ...(parentToolUseId !== undefined ? { parentToolUseId } : {}),
    })
    let file = byPath.get(payload.path)
    if (!file) {
      file = { path: payload.path, changes: [] }
      byPath.set(file.path, file)
      files.push(file)
    }
    file.changes.push(change)
  }

  function consumeFileRow(event: StoredFact | CorruptEventRowError): void {
    if (event instanceof CorruptEventRowError) {
      gaps++
      return
    }
    let fact: ReturnType<typeof readChangeFact>
    try { fact = readChangeFact(event) } catch { gaps++; return }
    if (fact.type === "file.changed") addChange(event, fact)
  }

  function consumeDiffSource(event: StoredFact): void {
    const source = { position: event.position, eventId: event.id, type: event.type }
    if (event.type === "file.artifact.recorded" && event.payload.artifactKind === "mutation_diff" && typeof event.payload.mutationId === "string") {
      runtimeDiffs.set(event.payload.mutationId, source)
    }
    let fact: ReturnType<typeof readChangeFact>
    try { fact = readChangeFact(event) } catch { return }
    if (fact.type === "tool.result.recorded") {
      if (asRecord(fact.payload.details)?.mutationEvidence) toolDiffs.set(fact.payload.toolUseId, source)
    } else if (fact.type === "tool.execution_output.recorded" && (fact.version === 3 || fact.version === 4) && fact.payload.mutationEvidence) {
      toolDiffs.set(fact.payload.toolUseId, source)
    }
  }

  function consumeRow(row: StoredFact | CorruptEventRowError, toolContent: ContentResolver): void {
    // A corrupt diff source is unretained, not an unknown gap; only file rows make history unknown.
    if (row instanceof CorruptEventRowError) {
      if (row.row.type === "file.changed") consumeFileRow(row)
      else if (row.row.type === "file.artifact.recorded") {
        try {
          const payload = JSON.parse(row.row.rawPayload)
          if (payload.artifactKind === "mutation_diff" && typeof payload.mutationId === "string") {
            runtimeDiffs.set(payload.mutationId, { position: row.position, eventId: row.row.eventId, type: row.row.type })
          }
        } catch { /* The corrupt artifact names no recoverable target. */ }
      }
    }
    else if (row.type === "file.changed") consumeFileRow(row)
    else consumeDiffSource(hydrateToolContentFact(row, toolContent))
  }

  // The position moves after each page, so a failed read leaves the pages
  // before it folded and the next replay reads on from there.
  let position = 0
  async function advance(): Promise<void> {
    const upper = await reader.capturePosition()
    while (position < upper) {
      const page = await reader.readPage({ aggregateId: `session:${sessionId}`, types: EDIT_TYPES }, upper, position, true)
      for (const row of page.facts) consumeRow(row, page.toolContent)
      position = page.continuationPosition ?? upper
      await yieldToNextTask()
    }
  }
  const lane = createOrderedLane()
  async function replay(): Promise<typeof api> {
    await lane.run(advance)
    return api
  }

  async function readDiff(source: DiffSource, change: Change): Promise<RetainedPatchSource> {
    const slice = await reader.readSlice({ sessionId, positions: [source.position], types: [source.type] }, true)
    const [stored] = slice.facts
    if (!stored || stored instanceof Error || slice.facts.length !== 1 || stored.id !== source.eventId) return { kind: "unretained" }
    const hydrated = hydrateToolContentFact(stored, slice.toolContent)
    try {
      const fact = readChangeFact(hydrated)
      if (fact.type === "tool.result.recorded") {
        const evidence = asRecord(fact.payload.details)?.mutationEvidence
        return evidence === undefined ? { kind: "unretained" }
          : await readManifestPatch(Schema.decodeUnknownSync(MutationEvidenceSchema)(evidence), change)
      }
      if (fact.type === "tool.execution_output.recorded" && (fact.version === 3 || fact.version === 4)) return fact.payload.mutationEvidence === undefined
        ? { kind: "unretained" }
        : await readManifestPatch(fact.payload.mutationEvidence, change)
      if (fact.type === "file.artifact.recorded" && fact.version === 4 && fact.payload.artifactKind === "mutation_diff" && fact.payload.mutationId === change.mutationId)
        return { kind: "evidence", evidence: fact.payload.evidence }
      return { kind: "unretained" }
    } catch {
      return { kind: "unretained" }
    }
  }

  async function readManifestPatch(evidence: MutationEvidence, change: Change): Promise<RetainedPatchSource> {
    const readNode = reader.readSessionContentNode
    if (!readNode) return { kind: "unretained" }
    const path = files.find(file => file.changes.includes(change))?.path
    let selected: RetainedPatchSource | undefined
    let offset = 0
    do {
      const page = await readMutationEvidenceFiles(evidence, offset, 128, hash => readNode(sessionId, hash))
      if (page.kind !== "available") return { kind: "unretained" }
      for (const entry of page.files) {
        if (entry.kind === "not_applied" || entry.kind === "removed_directory") continue
        const target = entry.kind === "omitted" ? entry : entry.file
        if (target.path !== path && target.path !== change.displayPath
          && target.displayPath !== path && target.displayPath !== change.displayPath) continue
        if (selected !== undefined) return { kind: "unretained" }
        selected = entry.kind === "omitted"
          ? { kind: entry.reason === "sensitive" ? "sensitive" : "unretained" }
          : { kind: "evidence", evidence: entry.file }
      }
      offset = page.nextOffset ?? evidence.manifest.entries
    } while (offset < evidence.manifest.entries)
    return selected ?? { kind: "unretained" }
  }

  /** The runtime's own diff wins over the tool's. */
  async function patchSourceFor(change: Change): Promise<RetainedPatchSource> {
    const runtime = change.mutationId === undefined ? undefined : runtimeDiffs.get(change.mutationId)
    const tool = change.toolUseId === undefined ? undefined : toolDiffs.get(change.toolUseId)
    const source = runtime ?? tool
    return source ? await readDiff(source, change) : { kind: "unretained" }
  }

  const api = Object.freeze({
    /** Every file this session changed, in the order of its first change, with
     *  each change in recorded order. A file whose changes cancel out stays. */
    files: (): readonly FileRow[] => files,
    /** How many file rows of the session do not read. */
    unknownFileMutationGaps: () => gaps,
    /** What the change's indexed diff source kept of its patch. */
    retainedPatch: async (change: Change): Promise<RetainedPatch> => resolveRetainedPatch(reader, sessionId, await patchSourceFor(change)),
  })
  return { replay }
}

/** Acquire the held fold of the recorded file edits of one session, with the
 * index of their diff sources, and fold only new bounded rows. The sessions it
 * launched record their own edits, which their own folds hold. Nothing reads project files. Malformed diff evidence leaves the
 * change unretained, never a session-wide failure. Store read failures still
 * propagate. */
export function getSessionFileEdits(reader: AsyncEventStateReadSurface, sessionId: string) {
  return heldProjection(reader, `session-file-edits:${sessionId}`, () => createSessionFileEdits(reader, sessionId)).replay()
}
export type SessionFileEdits = Awaited<ReturnType<typeof getSessionFileEdits>>
