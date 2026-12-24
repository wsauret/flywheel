import type { OutputProjectionDeps } from "../../src/orchestration/app-service/projections/output/output-projection.js"

/** The output projection's collaborators that a test does not exercise, each
 *  quiet: a block projects to itself, no cut holds a card, no fact is stored, no live work changes, and no kept command streams. A test spreads this first and states
 *  the collaborators it asserts on after it. */
export function quietOutputCollaborators(): Pick<OutputProjectionDeps, "projector" | "cutCard" | "onStored" | "onLiveWorkChanged" | "keptOutput"> {
  return {
    projector: () => async (block) => block,
    cutCard: () => undefined,
    onStored: () => () => {},
    onLiveWorkChanged: () => () => {},
    keptOutput: { liveOutput: () => ({}) },
  }
}
