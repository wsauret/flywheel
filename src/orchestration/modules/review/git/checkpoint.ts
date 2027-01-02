import type { StoredAttachment } from "../../../../infra/substrate/stored-images.js"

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
  /** The same tree as the person reviewed it: with each reviewed version, and without work that is still to review. */
  readonly reviewed: string
  /** The sources whose work is part of `base` and can never change. */
  readonly settled: ReadonlySet<string>
  /** The paths whose settled work could not be separated from that of others, and so was never shown. */
  readonly omitted: readonly string[]
  readonly pack?: StoredAttachment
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
  /** None for a repository whose point was too large to keep. */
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