import { expect, test } from "bun:test"
import { refusingEventWriter } from "../../../../helpers/event-writer-doubles.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"
import { NOTHING_REVIEWED } from "../../../../../src/orchestration/modules/review/git/checkpoint.js"
import { createReviewFrames } from "../../../../../src/orchestration/modules/review/git/frames.js"

test("an old chat without ownership evidence does not claim a clean review or query another chat's repository", async () => {
  const frames = createReviewFrames({ reader: {}, writer: refusingEventWriter(), stateDir: projectStateDir("/scratch"), sameGeneration: async () => false, command: async () => { throw new Error("Unexpected Git read") } })
  const answer = await frames.open("session", [], { checkpoint: null, ...NOTHING_REVIEWED }, undefined, new AbortController().signal)
  if (!answer.ok) throw new Error(answer.error)
  expect(answer.value.warnings.length).toBeGreaterThan(0)
  expect(answer.value.repositories).toEqual([])
})
