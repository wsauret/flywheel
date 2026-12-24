import { expect, test } from "bun:test"

import { fakeBrowserStorage } from "../src/test-support/browser-storage-fixture.js"
import { localInputStorage } from "./input-scope.js"

const ORIGIN = "http://127.0.0.1:4711"
/** The scope that v0.1.7 served in the page of the project at `/work/app`. */
const PATH_SCOPE = `local:${Buffer.from("/work/app").toString("base64url")}`

function checkpoint(scope: string, text: string) {
  return {
    version: 1, scope, composer: { active: { text, attachments: [] }, drafts: {}, questions: {} },
    outbox: [{ sessionId: "s1", id: "m1", input: { text: "queued", submissionIds: ["m1"] }, timestamp: 1 }],
  }
}

test("the draft, the queued messages and the prompt history that v0.1.7 saved under the project's path stay with the page", async () => {
  using storage = fakeBrowserStorage()
  const { records, values } = storage
  records.set(`tab\u0000${PATH_SCOPE}`, checkpoint(PATH_SCOPE, "draft"))
  records.set(`other-tab\u0000${PATH_SCOPE}`, checkpoint(PATH_SCOPE, "another tab"))
  values.set(`flywheel.history:${PATH_SCOPE}`, '["earlier prompt"]')

  const loaded = await localInputStorage(ORIGIN).load()
  expect(loaded?.composer?.active.text).toBe("draft")
  expect(loaded?.outbox?.map(({ input }) => input.text)).toEqual(["queued"])
  expect([...values]).toEqual([[`flywheel.history:${ORIGIN}`, '["earlier prompt"]']])
  // Each tab moves its own checkpoint when it loads.
  expect([...records.keys()].toSorted()).toEqual([`other-tab\u0000${PATH_SCOPE}`, `tab\u0000${ORIGIN}`])
})

test("what the page already saved under its origin stays", async () => {
  using storage = fakeBrowserStorage()
  const { records, values } = storage
  records.set(`tab\u0000${PATH_SCOPE}`, checkpoint(PATH_SCOPE, "older"))
  records.set(`tab\u0000${ORIGIN}`, checkpoint(ORIGIN, "newer"))
  values.set(`flywheel.history:${PATH_SCOPE}`, '["older"]')
  values.set(`flywheel.history:${ORIGIN}`, '["newer"]')

  expect((await localInputStorage(ORIGIN).load())?.composer?.active.text).toBe("newer")
  expect([...values]).toEqual([[`flywheel.history:${ORIGIN}`, '["newer"]']])
  expect([...records.keys()]).toEqual([`tab\u0000${ORIGIN}`])
})
