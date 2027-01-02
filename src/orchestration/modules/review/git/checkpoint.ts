import type { StoredAttachment } from "../../../../infra/substrate/stored-images.js"
import type { ReviewSource } from "../facts.js"

/** One version of a path, with the upstream tree that it belongs to. */
export interface TreeVersion {
  readonly path: string
  readonly version: string
  readonly upstream: string
  readonly pack?: StoredAttachment
}

/** One reviewed file, for a comparison that cannot start at the review point. */
export interface ReviewedFile extends TreeVersion {
  readonly repositoryId: string
}

/** The state of one repository that the person last reviewed. A later comparison starts here, so its cost does not grow
 *  with the reviews and the publications before. */
export interface ReviewPoint {
  /** The newest upstream commit that the session built on. */
  readonly tip: string
  /** The tree of the tip without the work of branches that could still move. */
  readonly base: string
  /** The state of the session when the person finished: the tip with all its work. */
  readonly reviewed: string
  /** The sources that no later comparison reads, as `settledAs` names them: their work is part of `base`, or others can
   *  have done it and the person saw it. */
  readonly settled: ReadonlySet<string>
  readonly pack?: StoredAttachment
}

/** How a point names a source. The session can rewrite a branch that it pushed, so that name also holds its commits. */
export const settledAs = ({ id, upstream, head, published, shared }: ReviewSource) => published || shared ? id : `${id} ${upstream} ${head}`

/** Whether the session still has each pushed branch as it was when it settled. `base` holds the work of those branches. */
export function isIntact({ settled }: Pick<ReviewPoint, "settled">, sources: readonly ReviewSource[]): boolean {
  const names = new Set(sources.map(settledAs))
  return [...settled].every(name => !name.includes(" ") || names.has(name))
}

/** What the person finished reviewing. */
export interface Checkpoint {
  readonly checkpoint: number | null
  readonly reviewed: readonly ReviewedFile[]
  /** By repository. */
  readonly points: ReadonlyMap<string, ReviewPoint>
}

/** One finished review, as it is recorded. */
export interface FinishedReview {
  readonly files: readonly Pick<ReviewedFile, "repositoryId" | "path" | "version" | "upstream">[]
  readonly packs: readonly StoredAttachment[]
  /** None for a repository in a review whose point an earlier build could not keep. */
  readonly points?: readonly (Omit<ReviewPoint, "settled" | "pack"> & {
    readonly repositoryId: string
    readonly settled: readonly string[]
    /** The settled sources of the point before stay settled. */
    readonly extends: boolean
  })[]
}

export const NOTHING_REVIEWED: Pick<Checkpoint, "reviewed" | "points"> = { reviewed: [], points: new Map() }

/** Adds one finished review to what was reviewed before. */
export function afterReview(before: Pick<Checkpoint, "reviewed" | "points">, { files, packs, points = [] }: FinishedReview): Pick<Checkpoint, "reviewed" | "points"> {
  const packOf = new Map(packs.map(pack => [pack.marker, pack]))
  const withPack = (repositoryId: string) => {
    const pack = packOf.get(repositoryId)
    return pack ? { pack } : {}
  }
  const versions = new Map(before.reviewed.map(file => [`${file.repositoryId}\0${file.path}`, file]))
  for (const file of files) versions.set(`${file.repositoryId}\0${file.path}`, { ...file, ...withPack(file.repositoryId) })
  const next = new Map(before.points)
  for (const { repositoryId } of files) next.delete(repositoryId)
  for (const { repositoryId, settled, extends: extended, ...point } of points) {
    const earlier = extended ? before.points.get(repositoryId)?.settled ?? [] : []
    next.set(repositoryId, { ...point, settled: new Set([...earlier, ...settled]), ...withPack(repositoryId) })
  }
  return { reviewed: [...versions.values()], points: next }
}