import { Log } from "../../../../infra/diagnostics/log.js"
import { durationMs } from "../../../../infra/diagnostics/operation-log.js"
import type { PositionedEventProjection } from "../../../../infra/substrate/projection/event-projection.js"
import type { AsyncEventReadSurface } from "../../../../infra/substrate/store/event-store-types.js"
import { workflowRunOwner } from "../../../module-contract/module-catalog.js"
import { createSessionMetadataProjection, createSessionPlacementProjection, recoverableMetadataProjection, sessionMetadataErrors, type PerSessionMetadataState } from "../../../session/metadata/session-metadata-projection.js"
import { workflowMembershipProjection } from "../../../session/metadata/workflow-membership.js"

const log = Log.create({ service: "command-folds" })

/** A held fold that a session command or a repair of the state Worker replays. */
export type CommandFold = Pick<PositionedEventProjection<object>, "foldPage">

/** The folds over every session or workflow of the project that the state
 *  Worker's commands replay, the shortest history first. They are the held
 *  projections that the commands read, so a prepared fold is the one that a
 *  command finds. The claim at open reads the active candidates and the moved
 *  directories, so those are current before the first answer. A fold of one
 *  session or one workflow is not here: a command reads the history of its
 *  own target only.
 *  @yields {CommandFold} The next fold, once the one before it was prepared. */
export async function* commandFolds(reader: AsyncEventReadSurface): AsyncGenerator<CommandFold, void> {
  yield workflowRunOwner().index(reader)
  yield workflowMembershipProjection(reader)
  yield createSessionPlacementProjection(reader)
  const catalog = createSessionMetadataProjection(reader)
  let prepared: PerSessionMetadataState | undefined
  yield {
    async foldPage() {
      const step = await catalog.foldPage()
      prepared = step.state
      return step
    },
  }
  // Only a listing that finds damaged metadata reads the recovery fold.
  if (prepared && !sessionMetadataErrors(prepared).next().done) yield recoverableMetadataProjection(reader)
}

/** Brings `folds` current and records the whole preparation once when it ends
 *  (ARCH-SUBSTRATE-060). Each step that `whileIdle` runs either finds the next
 *  fold, which can scan the fold before it, or runs one step of the fold: it
 *  restores one unit of the saved fold or folds one page. A fold that fails is
 *  left to the command that reads it, which then meets the same failure. Never
 *  rejects. */
export async function prepareCommandFolds(folds: AsyncIterable<CommandFold>, whileIdle: (step: () => Promise<boolean>) => Promise<boolean>): Promise<void> {
  const startedAt = performance.now()
  const remaining = folds[Symbol.asyncIterator]()
  const done = { folds: 0, failed: 0, pages: 0, restoreUnits: 0 }
  let longestStepMs = 0
  let fold: CommandFold | undefined
  const completed = await whileIdle(async () => {
    const stepStartedAt = performance.now()
    try {
      if (!fold) {
        const next = await remaining.next()
        if (next.done) return true
        fold = next.value
        return false
      }
      const { work, state } = await fold.foldPage()
      if (work === "page") done.pages += 1
      else done.restoreUnits += 1
      if (state) {
        done.folds += 1
        fold = undefined
      }
    } catch {
      // The projection recorded its failure.
      done.failed += 1
      fold = undefined
    } finally {
      longestStepMs = Math.max(longestStepMs, durationMs(stepStartedAt))
    }
    return false
  })
  log.info("command folds prepared", { completed, ...done, durationMs: durationMs(startedAt), longestStepMs })
}
