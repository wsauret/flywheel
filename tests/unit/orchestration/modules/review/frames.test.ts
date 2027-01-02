import { expect, test } from "bun:test"
import { refusingEventWriter } from "../../../../helpers/event-writer-doubles.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"
import { NOTHING_REVIEWED } from "../../../../../src/orchestration/modules/review/git/checkpoint.js"
import { createReviewFrames } from "../../../../../src/orchestration/modules/review/git/frames.js"

test("an old chat without ownership evidence shows nothing, says nothing about it, and queries no repository", async () => {
  const frames = createReviewFrames({ reader: {}, memory: new Map(), writer: refusingEventWriter(), stateDir: projectStateDir("/scratch"), sameGeneration: async () => false, command: async () => { throw new Error("Unexpected Git read") } })
  const answer = await frames.open("session", [], { checkpoint: null, ...NOTHING_REVIEWED }, undefined, new AbortController().signal)
  if (!answer.ok) throw new Error(answer.error)
  expect(answer.value.warnings).toEqual([])
  expect(answer.value.repositories).toEqual([])
})
