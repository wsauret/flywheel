import type { ProjectionPages } from "../../../../infra/substrate/projection/projection-pages.js"
import type { DegradedBlock } from "../../../../infra/substrate/events/output-blocks.js"
import type { StoredFact } from "../../../../infra/substrate/store/event-store-types.js"

// `type` (not `interface`) so the shape carries the implicit index signature
// `createEventProjection` requires of a projection state.
export interface DegradedTranscriptRecord {
  readonly kind: "degraded"
  readonly event: Pick<StoredFact, "aggregateId" | "type" | "version" | "position">
  readonly sourceEntryId?: string
  readonly sourceParentId?: string
  readonly ordinal: number
  /** The stored bytes that the gap stands for: one entry of a batch, or the
   *  whole fact when no single entry can carry them. */
  readonly raw: unknown
  readonly anchorLeafId: string | null
  readonly block: DegradedBlock
}


export interface DegradedFrontier {
  readonly length: number
  readonly unreadable: boolean
}

export class DegradedTranscriptSequence {
  readonly #records: DegradedTranscriptRecord[] = []
  readonly #saved: Map<string, DegradedTranscriptRecord> | undefined
  /** How many records the saved pages hold that this instance has not read. */
  #unread: number
  #unreadable: boolean

  constructor(pages?: ProjectionPages, saved?: DegradedFrontier) {
    this.#saved = pages?.map("degraded")
    this.#unread = saved?.length ?? 0
    this.#unreadable = saved?.unreadable ?? false
  }

  append(record: DegradedTranscriptRecord): void {
    this.#saved?.set(String(this.length), record)
    this.#records.push(record)
    if (record.block.failureClass === "decode_failure") this.#unreadable = true
  }

  frontier(): DegradedFrontier {
    return { length: this.length, unreadable: this.#unreadable }
  }

  /** Whether some entry of this conversation could not be decoded, so an
   *  entry whose parent is missing may have lost that parent to it. */
  get unreadable(): boolean {
    return this.#unreadable
  }

  materialize(): readonly DegradedTranscriptRecord[] {
    if (this.#unread > 0 && this.#saved) {
      const restored: DegradedTranscriptRecord[] = []
      for (let index = 0; index < this.#unread; index += 1) {
        const record = this.#saved.get(String(index))
        if (!record) throw new Error(`Saved conversation fold has no degraded record ${index}`)
        restored.push(record)
      }
      this.#records.unshift(...restored)
      this.#unread = 0
    }
    return this.#records
  }

  get length(): number {
    return this.#unread + this.#records.length
  }
}
