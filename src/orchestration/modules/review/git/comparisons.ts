import type { ReviewResult, ReviewScope } from "../../../../protocol/modules/review/index.js"
import type { ReviewSource } from "../ownership.js"
import { COMMITS_MAX, type GitAnswer } from "./git-reads.js"
import { GitRefused } from "./git-run.js"
import { checkCheckouts, type Checkouts } from "./checkouts.js"
import type { Checkpoint, ReviewedFile, ReviewPoint } from "./checkpoint.js"
import { reviewTrees, type FrameOptions, type Learned } from "./trees.js"

export type Comparison = Awaited<ReturnType<typeof reviewTrees>>

/** What Review opens on: all changes before the first finished review, and the changes since it after that. */
export const defaultScope = ({ checkpoint }: Checkpoint): ReviewScope => checkpoint === null ? "all" : "since"

export function refused(error: unknown) {
  const kind = error instanceof GitRefused ? error.refusal.kind : "failed"
  const reason = {
    "not-a-repository": "The repository is no longer available.",
    "revision-gone": "Part of the Git history is no longer available.",
    failed: "Git could not read these changes.",
  }
  return { ok: false, kind, error: reason[kind] } as const
}

export function answer<T>(result: GitAnswer<T>): T {
  if (!result.ok) throw new GitRefused(result.refusal)
  return result.value
}

interface ComparisonRequest {
  readonly sessionId: string
  readonly sources: readonly ReviewSource[]
  readonly checkpoint: Pick<Checkpoint, "reviewed" | "points">
  readonly scope: ReviewScope
  readonly signal: AbortSignal
  /** Receives a sentence for each part that the comparison leaves out. */
  readonly warnings: string[]
}

/** Gives the last answer for a repository that Git could not read just now. Without one, the repository is left out. */
type LastAnswer<T> = (repositoryId: string) => T | undefined

/** One repository of the session, after the status check of its checkouts and before its comparison. */
interface CheckedRepository {
  readonly id: string
  readonly label: string
  readonly sources: readonly ReviewSource[]
  readonly reviewed: readonly ReviewedFile[]
  readonly point: ReviewPoint | undefined
  readonly checkouts: Checkouts
  /** Makes the trees. `previous` is what the last comparison of this repository learned. */
  compare(previous: Learned | undefined): Promise<Comparison>
}

/** Compares the session's own work in each of its repositories, one after another, and answers what `read` makes of
 *  each. A `read` that needs no comparison costs only the status check. A repository that Git cannot read leaves a
 *  warning, and the answer is a refusal only when no repository could be read. An abort rejects with the signal's
 *  reason. */
export async function compareRepositories<T>(
  options: FrameOptions,
  { sessionId, sources, checkpoint, scope, signal, warnings }: ComparisonRequest,
  read: (repository: CheckedRepository) => Promise<T>,
  last: LastAnswer<T> = () => undefined,
): Promise<ReviewResult<readonly T[]>> {
  const owned = sources.filter(source => source.ownerSessionId === sessionId)
  if (!owned.length) warnings.push("This chat has no confirmed Git history. Changes cannot be attributed to it.")
  const latest = new Map(owned.map(source => [source.id.split(":")[0], source]))
  if ([...latest.values()].filter(source => !source.published).length > COMMITS_MAX) return { ok: false, kind: "unavailable", error: "Too many branches to separate this review." }
  const results: T[] = []
  const kept: T[] = []
  let failure: ReturnType<typeof refused> | undefined
  for (const [id, group] of Map.groupBy(owned, source => source.repositoryId)) {
    // SAFETY: Map.groupBy only produces nonempty groups.
    const { label, commonDir } = group[0]!
    if (group.some(source => source.commonDir !== commonDir)) {
      warnings.push(`${label}: The repository identity changed. Its changes are not included.`)
      continue
    }
    try {
      const reviewed = checkpoint.reviewed.filter(file => file.repositoryId === id)
      const point = checkpoint.points.get(id)
      const checkouts = await checkCheckouts(options, group, signal)
      results.push(await read({
        id, label, sources: group, reviewed, point, checkouts,
        compare: previous => reviewTrees(options, { sources: group, scope, reviewed, point, checkouts, warnings }, signal, previous),
      }))
    } catch (error) {
      signal.throwIfAborted()
      failure = refused(error)
      warnings.push(`${label}: ${failure.error}`)
      // A repository or a commit that is gone does not come back.
      const answered = failure.kind === "failed" ? last(id) : undefined
      if (answered !== undefined) kept.push(answered)
    }
  }
  return failure && !results.length ? failure : { ok: true, value: [...results, ...kept] }
}
