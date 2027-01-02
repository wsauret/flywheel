import type { ReviewResult, ReviewScope } from "../../../../protocol/modules/review/index.js"
import type { ReviewSource } from "../facts.js"
import { Git, GitRefused, LIST_MAX_BYTES, output } from "./git-run.js"
import { checkCheckouts, type Checkouts } from "./checkouts.js"
import type { Checkpoint, ReviewedFile, ReviewPoint } from "./checkpoint.js"
import { reviewTrees, type FrameOptions } from "./trees.js"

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

interface ComparisonRequest {
  readonly sessionId: string
  readonly sources: readonly ReviewSource[]
  readonly checkpoint: Checkpoint
  readonly scope: ReviewScope
  readonly signal: AbortSignal
  /** Receives a sentence for each repository that Git cannot read. */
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
  /** Makes the trees. */
  compare(): Promise<Comparison>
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
  const results: T[] = []
  const kept: T[] = []
  let failure: ReturnType<typeof refused> | undefined
  for (const [id, group] of Map.groupBy(owned, source => source.repositoryId)) {
    // SAFETY: Map.groupBy only produces nonempty groups.
    const { label, commonDir } = group[0]!
    try {
      const reviewed = checkpoint.reviewed.filter(file => file.repositoryId === id)
      const point = checkpoint.points.get(id)
      const { sources: counted, checkouts } = await countedSources(new Git(commonDir, options.command, signal), group, await checkCheckouts(options, group, signal))
      if (!counted.length) continue
      results.push(await read({
        id, label, sources: counted, reviewed, point, checkouts,
        compare: () => reviewTrees(options, { sources: counted, scope, finished: checkpoint.checkpoint, reviewed, point, checkouts }, signal),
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

/** The sources that hold work of the session. Work that was pushed always counts. Other commits count while a branch, a
 *  remote or a checkout has them: after an amend, a rebase or a squash, the session's work is in other commits. */
async function countedSources(git: Git, sources: readonly ReviewSource[], checkouts: Checkouts): Promise<{ readonly sources: readonly ReviewSource[]; readonly checkouts: Checkouts }> {
  const found = sources.filter(source => source.published || source.commits.length > 0 || checkouts.has(source))
  const uncertain = found.filter(source => !source.published && !source.pushed && source.commits.length > 0 && checkouts.get(source)?.head !== source.head)
  if (!uncertain.length) return { sources: found, checkouts }
  const list = (ids: Iterable<string>) => `${[...ids].join("\n")}\n`
  const heads = new Set(uncertain.map(({ head }) => head))
  const existing = (await output(git, ["cat-file", "--batch-check=%(objectname)"], list(heads))).split("\n").filter(line => heads.has(line))
  const lost = existing.length ? new Set((await git.run(["rev-list", "--stdin", "--not", "--all"], LIST_MAX_BYTES, [0], list(existing))).stdout.split("\n")) : new Set()
  const held = new Set(existing.filter(head => !lost.has(head)))
  const gone = new Set(uncertain.filter(({ head }) => !held.has(head)))
  // The checkout of such a source can still hold edits.
  const standing = new Map([...checkouts].map(([source, state]) => [gone.has(source) ? { ...source, upstream: state.head, head: state.head, commits: [] } : source, state]))
  return { sources: [...found.filter(source => !gone.has(source)), ...[...standing.keys()].filter(source => !checkouts.has(source))], checkouts: standing }
}
