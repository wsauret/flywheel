import { expect, test } from "bun:test"

import { browserInputReloadStorage } from "../src/client/input/input-reload-storage.js"
import { fakeBrowserStorage } from "../src/test-support/browser-storage-fixture.js"
import { inputScopeOf, movePhoneSelectionState } from "./selection-state.js"

test("a project's queued input and notifications dismissal saved under an earlier id read under its current id, and never replace state kept there", async () => {
  using storage = fakeBrowserStorage()
  const { records, values } = storage
  const earlier = { runtimeId: "machine", placementId: "earlier" }
  const current = { runtimeId: "machine", placementId: "current" }
  const dismissal = (selection: typeof earlier) => `flywheel.push-guide.dismissed:${JSON.stringify([selection.runtimeId, selection.placementId])}`
  const checkpoint = (text: string) => ({ version: 1, scope: inputScopeOf(earlier), composer: { active: { text, attachments: [] }, drafts: {}, questions: {} } })
  records.set(`tab\u0000${inputScopeOf(earlier)}`, checkpoint("queued"))
  values.set(dismissal(earlier), "2000")
  await movePhoneSelectionState(earlier, current)
  expect((await browserInputReloadStorage(inputScopeOf(current)).load())?.composer?.active.text).toBe("queued")
  expect(values.get(dismissal(current))).toBe("2000")
  expect(records.has(`tab\u0000${inputScopeOf(earlier)}`)).toBe(false)
  expect(values.has(dismissal(earlier))).toBe(false)

  records.set(`tab\u0000${inputScopeOf(earlier)}`, checkpoint("older"))
  values.set(dismissal(earlier), "1000")
  await movePhoneSelectionState(earlier, current)
  expect((await browserInputReloadStorage(inputScopeOf(current)).load())?.composer?.active.text).toBe("queued")
  expect(values.get(dismissal(current))).toBe("2000")
})
