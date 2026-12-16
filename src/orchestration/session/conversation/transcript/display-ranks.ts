import type { ProjectionPages } from "../../../../infra/substrate/projection/projection-pages.js"
import { SLOT_CHUNK } from "./display-sources.js"
import { toolSourceTable } from "./tool-source-index.js"

export interface DisplayRankFrontier {
  readonly slots: number
  readonly rows: number
}

/** One published revision of the ranks. */
export interface DisplayRankView {
  readonly slots: number
  readonly rows: number
  /** The rows of every slot before `slot`. */
  start(slot: number): number
  /** The slot that shows `row`, and the row's offset inside the slot. */
  locate(row: number): { readonly slot: number; readonly offset: number }
}

type Lookup<T> = Pick<ReadonlyMap<string, T>, "get">

const lowbit = (index: number): number => index & -index

/** Transcript rows over base slots. A slot shows one row, and a Code call
 *  also shows its operations after it, so a slot weighs one row plus its
 *  extras. The extras are stored per chunk of `SLOT_CHUNK` slots, and a
 *  Fenwick tree over the chunk weights converts between rows and slots. An
 *  append or a changed extra updates one chunk and a logarithmic path of the
 *  tree. Node `i` (1-based) sums the weights of chunks `[i - lowbit(i), i)`. */
export class DisplayRanks {
  private readonly tree: ReturnType<typeof toolSourceTable<number>>
  private readonly extras: ReturnType<typeof toolSourceTable<readonly number[]>>
  private slots: number
  private rows: number

  /** Continues the ranks saved at `frontier` in `pages`. Without a frontier
   *  the ranks begin empty, in collections that replace the saved ones, so
   *  a revision published before keeps reading its own. The collection
   *  names belong to the page format version. */
  constructor(pages?: ProjectionPages, frontier?: DisplayRankFrontier, invalidate: () => void = () => {}) {
    const open = <T>(name: string) => toolSourceTable(frontier ? pages?.map<T>(name) : pages?.replaceMap<T>(name), invalidate)
    this.tree = open("ranks")
    this.extras = open("extras")
    this.slots = frontier?.slots ?? 0
    this.rows = frontier?.rows ?? 0
  }

  get slotCount(): number { return this.slots }

  frontier(): DisplayRankFrontier {
    return { slots: this.slots, rows: this.rows }
  }

  append(extra: number): void {
    const chunk = Math.floor(this.slots / SLOT_CHUNK)
    const key = String(chunk)
    const fresh = this.slots % SLOT_CHUNK === 0
    this.extras.set(key, [...(fresh ? [] : this.extras.get(key) ?? []), extra])
    this.slots += 1
    this.rows += 1 + extra
    if (!fresh) {
      this.add(chunk, 1 + extra)
      return
    }
    const node = chunk + 1
    let weight = 1 + extra
    for (let child = node - 1; child > node - lowbit(node); child -= lowbit(child)) weight += nodeWeight(this.tree, child)
    this.tree.set(String(node), weight)
  }

  update(slot: number, extra: number): void {
    const chunk = Math.floor(slot / SLOT_CHUNK)
    const extras = [...chunkExtras(this.extras, chunk)]
    const delta = extra - (extras[slot % SLOT_CHUNK] ?? 0)
    if (!delta) return
    extras[slot % SLOT_CHUNK] = extra
    this.extras.set(String(chunk), extras)
    this.rows += delta
    this.add(chunk, delta)
  }

  publish(): DisplayRankView {
    const tree = this.tree.publish()
    const extras = this.extras.publish()
    const { slots, rows } = this
    const chunks = Math.ceil(slots / SLOT_CHUNK)
    const before = (chunk: number): number => {
      let sum = 0
      for (let node = chunk; node > 0; node -= lowbit(node)) sum += nodeWeight(tree, node)
      return sum
    }
    return {
      slots,
      rows,
      start(slot) {
        const chunk = Math.floor(slot / SLOT_CHUNK)
        const within = chunkExtras(extras, chunk).slice(0, slot % SLOT_CHUNK)
        return before(chunk) + within.reduce((sum, extra) => sum + 1 + extra, 0)
      },
      locate(row) {
        let chunk = 0
        let offset = row
        for (let step = chunks ? 2 ** Math.floor(Math.log2(chunks)) : 0; step > 0; step >>= 1) {
          const node = chunk + step
          if (node > chunks) continue
          const weight = nodeWeight(tree, node)
          if (weight > offset) continue
          chunk = node
          offset -= weight
        }
        for (const [index, extra] of chunkExtras(extras, chunk).entries()) {
          if (offset <= extra) return { slot: chunk * SLOT_CHUNK + index, offset }
          offset -= 1 + extra
        }
        throw new Error("Transcript block index is out of bounds")
      },
    }
  }

  private add(chunk: number, delta: number): void {
    const chunks = Math.ceil(this.slots / SLOT_CHUNK)
    for (let node = chunk + 1; node <= chunks; node += lowbit(node)) this.tree.set(String(node), nodeWeight(this.tree, node) + delta)
  }
}

function nodeWeight(tree: Lookup<number>, node: number): number {
  const value = tree.get(String(node))
  if (value === undefined) throw new Error(`Transcript rank ${node} is missing`)
  return value
}

function chunkExtras(extras: Lookup<readonly number[]>, chunk: number): readonly number[] {
  const value = extras.get(String(chunk))
  if (value === undefined) throw new Error(`Transcript rank chunk ${chunk} is missing`)
  return value
}
