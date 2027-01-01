import type { ServedProject } from "../../../module-contract/module-execution-environments.js"
import { isUtf8 } from "node:buffer"
import { Log } from "../../../../infra/diagnostics/log.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { MUTATION_DIFF_BOUND } from "../../../../infra/substrate/file-mutations/mutation-diff.js"
import { buildMutationBytesEvidence, buildMutationEvidence, createMutationDiffBudget, undiffedFileEvidence, type MutationEvidence, type MutationEvidenceEntry, type MutationFileEvidence } from "../../../../infra/substrate/file-mutations/mutation-evidence.js"
import type { StageSessionContentNodes } from "../../../../infra/substrate/session-content.js"
import { sha256Of } from "../../../../infra/substrate/runtime-facts/content-evidence.js"
import { publishFileMutationAttribution, settleFileMutationArtifact } from "../../../agent-runtime/tools/edit/file-mutation-artifact.js"
import type { FileEditPublication } from "../../../agent-runtime/tools/file-edits/file-edit-operation.js"
import type { ToolAttributionIdentity } from "../../../agent-runtime/tools/types.js"
import type { FileMutationFactWriter } from "../../../session/file-mutations/file-mutation-fact-writers.js"
import { parseFileMutationFact } from "../../../session/file-mutations/file-mutation-facts.js"

const log = Log.create({ service: "cloud-machine-landing" })

/** Where the record of a landing goes, and whose work it is. */
export interface LandingRecordTarget {
  readonly repositoryObservers?: ServedProject["repositoryObservers"]
  /** The writer of the agent's session. */
  readonly writer: Pick<FileMutationFactWriter, "stageSessionContentNodes" | "record">
  readonly conversationId: string
  /** The agent's session, and the session of each child that worked on the same machine. */
  readonly sessionIds: readonly string[]
}

/** `evidence` is the content of the durable record. `unrecorded` says why a landing that needed one has none, so that
 *  nobody accepts its files as recorded. A landing that needed no record has neither. */
export interface RecordOutcome {
  readonly evidence?: MutationEvidence
  readonly unrecorded?: string
}

/** One version of a file, with its digest when the caller knows it. */
interface FileVersion { readonly content: Uint8Array; readonly sha256?: string | undefined }

/** Gathers the files that one landing brought into its one durable record, `file.landing.recorded`, and offers those that
 *  it published to Git attribution. It writes no `file.changed` fact, because each edit was recorded when the agent made
 *  it, and a second one would date every change after every test (ARCH-TOOLS-101). */
export class LandingRecord {
  /** The newest entry of each file of the work that the project holds. */
  readonly #held = new Map<string, MutationEvidenceEntry>()
  // Publication survives a failure to stage or store its evidence.
  readonly #applied = new Set<string>()
  readonly #notApplied: MutationEvidenceEntry[] = []
  readonly #budget = createMutationDiffBudget()
  readonly #stage: StageSessionContentNodes | undefined
  #changes = 0
  #failure: string | undefined

  /** `base` is the state that the landed work started from. */
  constructor(readonly id: string, readonly base: string, readonly target: LandingRecordTarget | undefined, readonly attribution: ToolAttributionIdentity | undefined) {
    this.#stage = target?.writer.stageSessionContentNodes.bind(target.writer)
  }

  /** A file that the landing published, with the change that this made to the project. */
  async applied({ plan, before, bytes, sha256 }: FileEditPublication): Promise<void> {
    const { path, authority } = plan.admitted
    // The content of a link is no line that an agent wrote.
    if (before?.metadata.kind !== "symlink" && plan.metadata?.kind !== "symlink") {
      settleFileMutationArtifact(this.#attributed(), { path: authority.canonicalPath, beforeContent: before?.content ?? "", afterContent: bytes ?? "" })
    }
    await this.holds(path, authority.canonicalPath, before && { content: before.content, sha256: sha256.before }, bytes && { content: bytes, sha256: sha256.after })
  }

  /** A file of the work that the project holds, with its change from `before` to `after`. It replaces what the record
   *  held of the file at `path`, and is not offered to attribution. */
  async holds(path: string, canonicalPath: string, before: FileVersion | undefined, after: FileVersion | undefined): Promise<void> {
    if (!this.#stage) return
    this.#applied.add(canonicalPath)
    const versions = [before, after].flatMap(version => version ? [version.content] : [])
    // A name that is not UTF-8 has no exact text, and stored text must be exact.
    const file = { mutationId: `${this.id}:${this.#changes++}`, path: canonicalPath.toWellFormed(), displayPath: path.toWellFormed() }
    const undiffed = async (patch: Parameters<typeof undiffedFileEvidence>[0]["patch"]): Promise<MutationFileEvidence> => undiffedFileEvidence({ ...file, before: await identity(before), after: await identity(after), patch })
    try {
      const evidence = versions.reduce((sum, content) => sum + content.byteLength, 0) > MUTATION_DIFF_BOUND.bytes ? await undiffed({ kind: "omitted", reason: "target_over_bound" })
        : !versions.every(content => isUtf8(content)) ? await undiffed({ kind: "unavailable" })
        // Equal versions have no diff: only the executable mark or the kind of entry changed.
        : await buildMutationBytesEvidence({ ...file, before: before?.content, after: after?.content }, this.#stage, this.#budget) ?? await undiffed({ kind: "unavailable" })
      this.#held.set(path, { kind: "applied", file: evidence })
    } catch (error) {
      this.incomplete(error)
    }
  }

  /** The record cannot state a file that the project holds, so it must not be written. */
  incomplete(error: unknown): void {
    this.#failure ??= errorMessage(error)
  }

  notApplied(path: string, reason: string): void {
    this.#notApplied.push({ kind: "not_applied", path: path.toWellFormed(), reason })
  }

  /** Offers the published files to attribution and writes the record. Work that landed always gets one, also when it
   *  brought no file, because its absence would leave the agent's own records of its edits as the last word on them. A
   *  conflict or a failure gets one when the project holds a part of the work. A failure to write it is logged and
   *  answered. */
  async settle(outcome: "landed" | "conflict" | "failed"): Promise<RecordOutcome> {
    publishFileMutationAttribution(this.#attributed())
    if (!this.target) return {}
    const { writer, conversationId, sessionIds } = this.target
    const observers = this.target.repositoryObservers?.()
    const observed = async (result: RecordOutcome) => {
      if (observers?.length) {
        const applied = [...this.#applied]
        const complete = outcome === "landed" && this.#notApplied.length === 0 && !!result.evidence
        await Promise.allSettled(observers.map(async observer => observer.landing?.({ sessionIds, conversationId, applied, complete })))
      }
      return result
    }
    if (!this.#stage || (outcome !== "landed" && this.#held.size === 0 && this.#failure === undefined)) return observed({})
    try {
      if (this.#failure !== undefined) throw new Error(this.#failure)
      const mutationEvidence = await buildMutationEvidence([...this.#held.values(), ...this.#notApplied], this.#stage)
      const stored = await writer.record(parseFileMutationFact({
        type: "file.landing.recorded", version: 1, actor: "flywheel",
        payload: { landingId: this.id, base: this.base, conversationId, sessionIds, outcome, mutationEvidence },
      }))
      if (!stored) throw new Error("the session's store refused the record")
      return observed({ evidence: mutationEvidence })
    } catch (error) {
      const unrecorded = errorMessage(error)
      log.warn("the record of a landing could not be written", { landingId: this.id, sessionId: sessionIds[0], error: unrecorded })
      return observed({ unrecorded })
    }
  }

  #attributed() {
    return { toolUseId: this.id, ...(this.attribution ? { attributionIdentity: this.attribution } : {}) }
  }
}

async function identity(version: FileVersion | undefined): Promise<MutationFileEvidence["before"]> {
  return version ? { bytes: version.content.byteLength, sha256: version.sha256 ?? await sha256Of(version.content) } : null
}
