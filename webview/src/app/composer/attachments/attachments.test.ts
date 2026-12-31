import assert from "node:assert/strict"
import { test } from "node:test"
import { mountComposerSubmission } from "../composer-submission-loader-fixture.js"

test("an image that cannot be decoded is refused as unreadable, not as its own type (PI-INTERACTION-031)", async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "createImageBitmap")
  Object.defineProperty(globalThis, "createImageBitmap", { configurable: true, value: async () => { throw new Error("The source image could not be decoded.") } })
  const mounted = mountComposerSubmission()
  try {
    await mounted.attach("fake.png", "image/png")
    assert.equal(mounted.attachmentCount(), 0)
    assert.deepEqual(mounted.reports, ["Flywheel can attach images and text files. Flywheel could not decode fake.png for attachment."])
  } finally {
    mounted.dispose()
    if (original) Object.defineProperty(globalThis, "createImageBitmap", original)
    else Reflect.deleteProperty(globalThis, "createImageBitmap")
  }
})
