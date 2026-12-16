import { expect, it } from "bun:test"
import { createLiveRenderableRef } from "../../../../src/tui/components/composer/create-live-renderable-ref.js"

class FakeRenderable extends EventTarget {
  once(event: string, listener: () => void): this {
    this.addEventListener(event, listener, { once: true })
    return this
  }
}

it("clears the live renderable only when its own destroyed event arrives", () => {
  const ref = createLiveRenderableRef<FakeRenderable>()
  const first = new FakeRenderable()
  const replacement = new FakeRenderable()

  ref.attach(first)
  expect(ref.current()).toBe(first)
  ref.attach(replacement)
  first.dispatchEvent(new Event("destroyed"))
  expect(ref.current()).toBe(replacement)
  replacement.dispatchEvent(new Event("destroyed"))
  expect(ref.current()).toBeNull()
})
