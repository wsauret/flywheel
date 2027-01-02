import { isDeepStrictEqual } from "node:util"
import type { ReviewResult, ReviewTotals } from "../../../../protocol/modules/review/index.js"
import type { ReviewSource } from "../ownership.js"
import { nameOf } from "./checkouts.js"
import type { Checkpoint, ReviewedFile, ReviewPoint } from "./checkpoint.js"
import { answer, compareRepositories, defaultScope } from "./comparisons.js"
import type { FrameOptions, Learned } from "./trees.js"

/** All that the totals of one repository rest on. */
interface Inputs {
  readonly sources: readonly ReviewSource[]
  readonly reviewed: readonly ReviewedFile[]
  readonly point: ReviewPoint | undefined
  readonly checkouts: string | undefined
}

interface Reading {
  readonly inputs: Inputs
  readonly learned: Learned
  readonly totals: ReviewTotals
}

/** Reads how big the comparison is that Review opens on, over all of the session's repositories. It lists no file.
 *
 *  A repository where nothing changed since its last reading costs one status check of each live checkout, and no
 *  process without one. */
export function createGitTotals(options: FrameOptions, now = Date.now) {
  const readings = new Map<string, Reading>()

  return async (sessionId: string, sources: readonly ReviewSource[], checkpoint: Checkpoint, signal: AbortSignal): Promise<ReviewResult<ReviewTotals>> => {
    const keyOf = (repositoryId: string) => JSON.stringify([sessionId, repositoryId])
    const result = await compareRepositories(options, {
      sessionId, sources, checkpoint, scope: defaultScope(checkpoint), signal, warnings: [],
    }, async repository => {
      const key = keyOf(repository.id)
      const last = readings.get(key)
      // Named before the comparison reads a file, so that an edit during it is a change for the next reading.
      const inputs: Inputs = { sources: repository.sources, reviewed: repository.reviewed, point: repository.point, checkouts: await nameOf(repository.checkouts, now) }
      if (last && inputs.checkouts !== undefined && isDeepStrictEqual(last.inputs, inputs)) return last.totals
      const { root, range, reads, learned, release } = await repository.compare(last?.learned)
      try {
        const totals = answer(await reads.totals(root, range, signal))
        readings.set(key, { inputs, learned, totals })
        return totals
      } finally {
        await release()
      }
    }, repositoryId => readings.get(keyOf(repositoryId))?.totals)
    if (!result.ok) return result
    return { ok: true, value: result.value.reduce((sum, one) => ({
      files: sum.files + one.files, additions: sum.additions + one.additions, deletions: sum.deletions + one.deletions,
    }), { files: 0, additions: 0, deletions: 0 }) }
  }
}
