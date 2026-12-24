import { dirname } from "node:path"
import { Schema } from "effect"
import { buildMutationDiff, mutationDiffLineCounts, MUTATION_DIFF_BOUND, type MutationDiffTarget } from "./mutation-diff.js"
import {
  buildSessionContent, buildSessionContentManifest, readSessionContentRecords, copySessionContentTree,
  assertSessionContentReferenceSync, assertSessionContentManifestSync,
  type ReadSessionContentNodeSync,
  type ReadSessionContentNode, type StageSessionContentNodes, type SessionContentUnavailable,
} from "../session-content.js"
import {
  MutationFileEvidenceSchema, MutationDisplayFileEvidenceSchema, MutationEvidenceEntrySchema,
  MutationEvidenceSchema, MutationEvidenceSampleSchema, MUTATION_EVIDENCE_BUDGET, MUTATION_EVIDENCE_SUMMARY_BYTES,
} from "./mutation-evidence-schema.js"

export type MutationFileEvidence = typeof MutationFileEvidenceSchema.Type
export type MutationDisplayFileEvidence = typeof MutationDisplayFileEvidenceSchema.Type
export type MutationEvidenceEntry = typeof MutationEvidenceEntrySchema.Type
export type MutationEvidence = typeof MutationEvidenceSchema.Type

/** The diffs that one tool call can still keep. Every publication of the call spends the same budget. */
export interface MutationDiffBudget {
  diffs: number
  bytes: number
}

/** The whole diff budget of one tool call. */
export function createMutationDiffBudget(): MutationDiffBudget {
  return { diffs: MUTATION_EVIDENCE_BUDGET.diffs, bytes: MUTATION_EVIDENCE_BUDGET.diffBytes }
}

const decodeFile = Schema.decodeUnknownSync(MutationFileEvidenceSchema, { onExcessProperty: "error" })
const decodeEntry = Schema.decodeUnknownSync(MutationEvidenceEntrySchema, { onExcessProperty: "error" })
const decodeSummary = Schema.decodeUnknownSync(MutationEvidenceSchema, { onExcessProperty: "error" })

/** Prove a per-file settlement before its owning transaction commits. */
export function assertMutationFileEvidence(value: unknown, read: ReadSessionContentNodeSync): void {
  const file = decodeFile(value)
  if (file.patch.kind === "retained") assertSessionContentReferenceSync(file.patch.reference, read)
}

/** Manifest records are typed file descriptors, not opaque content identities. */
export function assertMutationEvidence(value: unknown, read: ReadSessionContentNodeSync): void {
  const evidence = decodeSummary(value)
  let applied = 0
  let retainedFiles = 0
  let notApplied = 0
  let unknownChanges = 0
  let removedDirectories = 0
  assertSessionContentManifestSync(evidence.manifest, read, record => {
    const entry = decodeEntry(JSON.parse(record))
    if (entry.kind === "removed_directory") removedDirectories += 1
    else if (entry.kind === "applied" || entry.kind === "display") {
      applied += 1
      if (entry.file.patch.kind === "retained") retainedFiles += 1
      if (entry.file.patch.kind === "retained") assertSessionContentReferenceSync(entry.file.patch.reference, read)
    } else if (entry.kind === "omitted") unknownChanges += 1
    else notApplied += 1
  })
  if (retainedFiles !== evidence.retainedFiles || notApplied !== evidence.notApplied) throw new Error("Mutation evidence count mismatch")
  const unlistedApplied = evidence.applied - applied
  const unlistedUnknown = (evidence.unknownChanges ?? 0) - unknownChanges
  if (unlistedApplied < 0 || unlistedUnknown < 0 || unlistedApplied + unlistedUnknown !== (evidence.unlistedFiles ?? 0)) throw new Error("Changed file count mismatch")
  if (removedDirectories !== (evidence.removedDirectories ?? 0)) throw new Error("Removed directory count mismatch")
}

/** Copies every node that version 2 mutation evidence `value` references,
 *  its manifest and each retained patch, from `read` into `stage`, so a copy
 *  of the message that carries it proves in another session. Earlier
 *  versions reference no session content and copy nothing. */
export async function copyMutationEvidence(value: unknown, read: ReadSessionContentNode, stage: StageSessionContentNodes): Promise<void> {
  if (typeof value !== "object" || value === null || !("version" in value) || value.version !== 2) return
  const evidence = decodeSummary(value)
  const patches: string[] = []
  await copySessionContentTree(evidence.manifest.root, read, stage, (record) => {
    const entry = decodeEntry(JSON.parse(record))
    if ((entry.kind === "applied" || entry.kind === "display") && entry.file.patch.kind === "retained") patches.push(entry.file.patch.reference.root)
  })
  for (const root of patches) await copySessionContentTree(root, read, stage)
}

function identity(endpoint: MutationDiffTarget["before"]): MutationFileEvidence["before"] {
  return endpoint.kind === "absent" ? null : {
    bytes: Buffer.byteLength(endpoint.text),
    sha256: new Bun.CryptoHasher("sha256").update(endpoint.text).digest("hex"),
  }
}

/** Why a file's evidence holds no patch. */
export type UndiffedPatch = Exclude<MutationFileEvidence["patch"], { readonly kind: "retained" }>

/** The evidence of a change whose diff is not kept, from the identities of its endpoints. */
export function undiffedFileEvidence(input: Pick<MutationFileEvidence, "mutationId" | "path" | "before" | "after"> & {
  readonly patch: UndiffedPatch
  readonly displayPath?: string; readonly conflictMarkers?: boolean
}): MutationFileEvidence {
  return {
    version: 1, mutationId: input.mutationId, path: input.path, displayPath: input.displayPath ?? input.path,
    change: input.before === null ? "added" : input.after === null ? "removed" : "modified",
    before: input.before, after: input.after,
    retainedLines: 0, renderedLines: 0, omittedLines: 0, addedLines: 0, removedLines: 0,
    patch: input.patch, conflictMarkers: input.conflictMarkers ?? false,
  }
}

/** Retain the existing patch policy within `budget`, then stage all patch chunks before returning.
 * Each comparison spends one diff of the budget, also when its patch is not kept, so the budget bounds the
 * comparisons too. With none left, no patch is built or staged.
 * Unchanged endpoints return null. This does not authorize or publish a file change. */
export async function buildMutationFileEvidence(
  input: MutationDiffTarget & {
    readonly mutationId: string; readonly displayPath?: string; readonly conflictMarkers?: boolean
    readonly action?: string; readonly reach?: string; readonly name?: string
  },
  stage: StageSessionContentNodes,
  budget: MutationDiffBudget = createMutationDiffBudget(),
): Promise<MutationFileEvidence | null> {
  if ((input.before.kind === "text" && !input.before.text.isWellFormed()) || (input.after.kind === "text" && !input.after.text.isWellFormed())) throw new Error("Mutation evidence must be strict UTF-8")
  if (input.before.kind === "absent" ? input.after.kind === "absent" : input.after.kind === "text" && input.after.text === input.before.text) return null
  let reason: Extract<UndiffedPatch, { readonly kind: "omitted" }>["reason"] = "call_over_budget"
  let diff: { readonly unifiedDiff: string; readonly omittedLines?: number } | undefined
  if (budget.diffs > 0) {
    budget.diffs -= 1
    const { files: [file], omissions: [omission] } = buildMutationDiff([input])
    const refused = omission ? omission.reason : file && spendDiffBytes(file.unifiedDiff, budget)
    if (refused) reason = refused
    else diff = file
  }
  const counts = mutationDiffLineCounts(diff?.unifiedDiff ?? "")
  const omittedLines = diff?.omittedLines ?? 0
  return decodeFile({
    ...undiffedFileEvidence({ ...input, before: identity(input.before), after: identity(input.after), patch: { kind: "omitted", reason } }),
    ...(diff ? { patch: { kind: "retained", reference: await buildSessionContent(diff.unifiedDiff, stage) } } : {}),
    retainedLines: counts.rendered, renderedLines: counts.rendered + omittedLines, omittedLines,
    addedLines: counts.added, removedLines: counts.removed,
    ...(input.action === undefined ? {} : { action: input.action }),
    ...(input.reach === undefined ? {} : { reach: input.reach }),
    ...(input.name === undefined ? {} : { name: input.name }),
  })
}

/** Spends the bytes of `patch` from `budget`, or returns why the evidence does not keep it: it is over the byte
 * bound of one diff, or it does not fit the bytes that the call has left. A patch that is not kept spends nothing. */
export function spendDiffBytes(patch: string, budget: MutationDiffBudget): "target_over_bound" | "call_over_budget" | undefined {
  const bytes = Buffer.byteLength(patch)
  if (bytes > MUTATION_DIFF_BOUND.bytes) return "target_over_bound"
  if (bytes > budget.bytes) return "call_over_budget"
  budget.bytes -= bytes
  return undefined
}

/** Builds evidence for observed bytes, which must be UTF-8 text. */
export async function buildMutationBytesEvidence(
  input: { readonly mutationId: string; readonly path: string; readonly displayPath?: string; readonly before: Uint8Array | undefined; readonly after: Uint8Array | undefined; readonly conflictMarkers?: boolean },
  stage: StageSessionContentNodes,
  budget?: MutationDiffBudget,
): Promise<MutationFileEvidence | null> {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  const before = input.before === undefined ? undefined : decoder.decode(input.before)
  const after = input.after === undefined ? undefined : decoder.decode(input.after)
  return buildMutationFileEvidence({
    mutationId: input.mutationId, path: input.path, displayPath: input.displayPath ?? input.path,
    conflictMarkers: input.conflictMarkers ?? false,
    before: before === undefined ? { kind: "absent" } : { kind: "text", text: before },
    after: after === undefined ? { kind: "absent" } : { kind: "text", text: after },
  }, stage, budget)
}

/** Build one settled-prefix manifest. Applied files alone contribute line
 * totals; an omitted entry that states its change also counts in the change
 * totals. Not-applied entries carry reasons and no filesystem authority.
 * The manifest lists the first `MUTATION_EVIDENCE_BUDGET.files` changed files; the
 * totals also count the files past them, which `unlistedFiles` states. Every
 * not-applied entry stays listed, because no other record names a refused change.
 * Each removed directory entry precedes the entries it holds; samples name the
 * directory in place of those entries. */
export async function buildMutationEvidence(entries: Iterable<MutationEvidenceEntry>, stage: StageSessionContentNodes): Promise<MutationEvidence> {
  const totals = { applied: 0, retainedFiles: 0, omissions: 0, notApplied: 0, added: 0, modified: 0, removed: 0, addedLines: 0, removedLines: 0, conflictMarkers: 0 }
  let unknownChanges = 0
  let unlistedFiles = 0
  const removedDirectories = new Set<string>()
  let filesInRemovedDirectories = 0
  const samples: (typeof MutationEvidenceSampleSchema.Type)[] = []
  function* records(): Generator<string> {
    for (const raw of entries) {
      const entry = decodeEntry(raw)
      if (entry.kind === "removed_directory") {
        removedDirectories.add(entry.path)
        if (samples.length < 3) samples.push({ kind: "removed_directory", path: entry.displayPath, files: entry.files, bytes: entry.bytes })
        yield JSON.stringify(entry)
        continue
      }
      const grouped = removedDirectories.size > 0 && inRemovedDirectory(entry.kind === "applied" || entry.kind === "display" ? entry.file.path : entry.path, removedDirectories)
      if (grouped) filesInRemovedDirectories += 1
      const listed = entry.kind === "not_applied" || totals.applied + unknownChanges < MUTATION_EVIDENCE_BUDGET.files
      if (entry.kind === "applied" || entry.kind === "display") {
        totals.applied += 1
        if (listed && entry.file.patch.kind === "retained") totals.retainedFiles += 1
        totals[entry.file.change] += 1
        totals.addedLines += entry.file.addedLines
        totals.removedLines += entry.file.removedLines
        if (entry.file.patch.kind !== "retained" || entry.file.omittedLines > 0) totals.omissions += 1
        if (entry.file.conflictMarkers) totals.conflictMarkers += 1
      } else if (entry.kind === "omitted") {
        totals.omissions += 1
        unknownChanges += 1
        if (entry.change) totals[entry.change] += 1
      } else totals.notApplied += 1
      if (!grouped && samples.length < 3) samples.push(entry.kind === "applied" || entry.kind === "display"
        ? { kind: "applied", path: entry.file.displayPath, ...(entry.file.conflictMarkers ? { conflictMarkers: true } : {}) }
        : { kind: entry.kind, path: entry.kind === "omitted" ? entry.displayPath : entry.path, reason: entry.reason })
      if (listed) yield JSON.stringify(entry)
      else unlistedFiles += 1
    }
  }
  const manifest = await buildSessionContentManifest(records(), stage)
  const summary = {
    version: 2 as const, manifest, ...totals, ...(unknownChanges > 0 ? { unknownChanges } : {}),
    ...(removedDirectories.size > 0 ? { removedDirectories: removedDirectories.size, filesInRemovedDirectories } : {}),
    ...(unlistedFiles > 0 ? { unlistedFiles } : {}), samples,
  }
  while (Buffer.byteLength(JSON.stringify(summary)) > MUTATION_EVIDENCE_SUMMARY_BYTES && samples.length > 0) samples.pop()
  return decodeSummary(summary)
}

/** Whether `path` lies below one of `directories`, all in the same path form. */
function inRemovedDirectory(path: string, directories: ReadonlySet<string>): boolean {
  for (let child = path, parent = dirname(path); parent !== child && parent !== "."; child = parent, parent = dirname(parent)) {
    if (directories.has(parent)) return true
  }
  return false
}

/** Read only selected file pages. Invalid descriptors yield unavailable, not
 * a partially successful page. Storage-service errors propagate to the caller. */
export async function readMutationEvidenceFiles(
  evidence: MutationEvidence, offset: number, limit: number, read: ReadSessionContentNode,
): Promise<SessionContentUnavailable | { readonly kind: "available"; readonly files: readonly MutationEvidenceEntry[]; readonly nextOffset: number | null }> {
  const summary = decodeSummary(evidence)
  const page = await readSessionContentRecords(summary.manifest, offset, limit, read)
  if (page.kind === "unavailable") return page
  try {
    return { kind: "available", files: page.records.map(record => decodeEntry(JSON.parse(record))), nextOffset: page.nextOffset }
  } catch {
    return { kind: "unavailable", reason: "corrupt" }
  }
}
