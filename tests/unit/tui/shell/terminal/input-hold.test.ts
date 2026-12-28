import { describe, expect, it } from "bun:test"
import { KeyEvent, PasteEvent } from "@opentui/core"
import { createInputHold } from "../../../../../src/tui/shell/terminal/input-hold.js"

const key = (name: string, ctrl = false): KeyEvent => new KeyEvent({ name, ctrl, meta: false, shift: false, option: false, sequence: name, number: false, raw: name, eventType: "press", source: "raw" })
const paste = (text: string): PasteEvent => new PasteEvent(new TextEncoder().encode(text))

function hold() {
  const ran: string[] = []
  const ranAt: number[] = []
  const clock = { now: 0 }
  const input: ReturnType<typeof createInputHold> = createInputHold({
    processParsedKey: (parsed) => { const event = new KeyEvent(parsed); if (input.take(event)) return true; ran.push(event.name); ranAt.push(input.inputAt()); return true },
    processPaste: (bytes) => { ran.push(new TextDecoder().decode(bytes)) },
  }, () => clock.now)
  return { ...input, ran, ranAt, clock, settle: async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() } }
}

describe("createInputHold", () => {
  it("holds keys and pastes from every listener, and runs them again in their order once the place is there", async () => {
    const t = hold()
    expect(t.take(key("a"))).toBe(false)
    const { promise, resolve } = Promise.withResolvers<boolean>()
    t.until(promise)
    const held = key("b")
    expect([t.take(held), t.take(paste("text")), t.take(key("c"))]).toEqual([true, true, true])
    expect([held.defaultPrevented, held.propagationStopped]).toEqual([true, true])
    // The exit key never waits.
    expect(t.take(key("c", true))).toBe(false)
    expect(t.ran).toEqual([])
    resolve(true)
    await t.settle()
    expect(t.ran).toEqual(["b", "text", "c"])
    expect(t.take(key("d"))).toBe(false)
  })

  const refused = async (): Promise<boolean> => { throw new Error("no place") }
  it.each([{ why: "answers no", opened: async () => false }, { why: "fails", opened: refused }])("drops what it holds when the place $why", async ({ opened }) => {
    const t = hold()
    t.until(opened())
    t.take(key("a"))
    await t.settle()
    expect(t.ran).toEqual([])
    expect(t.take(key("b"))).toBe(false)
  })

  it("tells when the person pressed a held key, also after a second hold took it again", async () => {
    const t = hold()
    const first = Promise.withResolvers<boolean>()
    const second = Promise.withResolvers<boolean>()
    t.until(first.promise)
    t.clock.now = 100
    t.take(key("a"))
    void first.promise.then(() => { t.until(second.promise) })
    t.clock.now = 5000
    first.resolve(true)
    await t.settle()
    t.clock.now = 9000
    second.resolve(true)
    await t.settle()
    expect([t.ran, t.ranAt, t.inputAt()]).toEqual([["a"], [100], 9000])
  })

  it("ends with a key that goes elsewhere, and drops what the place would have got", async () => {
    const t = hold()
    const { promise, resolve } = Promise.withResolvers<boolean>()
    t.until(promise, (pressed) => pressed.ctrl && pressed.name === "s")
    expect([t.take(key("a")), t.take(key("s", true)), t.take(key("b"))]).toEqual([true, false, false])
    resolve(true)
    await t.settle()
    expect(t.ran).toEqual([])
  })

  it("gives everything to the last place when a second one opens first", async () => {
    const t = hold()
    const first = Promise.withResolvers<boolean>()
    const second = Promise.withResolvers<boolean>()
    t.until(first.promise)
    t.take(key("a"))
    t.until(second.promise)
    t.take(key("b"))
    first.resolve(true)
    await t.settle()
    expect(t.ran).toEqual([])
    second.resolve(true)
    await t.settle()
    expect(t.ran).toEqual(["a", "b"])
  })
})
