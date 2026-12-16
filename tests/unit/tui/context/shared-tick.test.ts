import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import { createTickPool } from "../../../../src/tui/context/tick-pool.js"

describe("tick pool", () => {
  beforeEach(() => { jest.useFakeTimers() })
  afterEach(() => { jest.useRealTimers() })

  it("shares elapsed ticks with late subscribers until the last listener leaves", () => {
    const { pool, dispose: disposePool } = createRoot(dispose => ({ pool: createTickPool(), dispose }))
    const [active, setActive] = createSignal(true)
    const first = createRoot(stop => ({ tick: pool.createSharedTick(5, active), stop }))
    try {
      jest.advanceTimersByTime(5)
      expect(first.tick()).toBe(1)
      const second = createRoot(stop => ({ tick: pool.createSharedTick(5, () => true), stop }))
      expect(second.tick()).toBe(1)
      setActive(false)
      expect(first.tick()).toBe(0)
      first.stop()
      jest.advanceTimersByTime(5)
      expect(second.tick()).toBe(2)
      second.stop()
      jest.advanceTimersByTime(5)
      expect(second.tick()).toBe(2)
    } finally { disposePool() }
  })

  it("stops every interval when the pool owner leaves before its listeners", () => {
    const { pool, dispose: disposePool } = createRoot(dispose => ({ pool: createTickPool(), dispose }))
    const { fast, slow, stop: stopListeners } = createRoot(stop => ({
      fast: pool.createSharedTick(5, () => true),
      slow: pool.createSharedTick(10, () => true),
      stop,
    }))
    try {
      jest.advanceTimersByTime(10)
      disposePool()
      jest.advanceTimersByTime(10)
      expect([fast(), slow()]).toEqual([2, 1])
    } finally { stopListeners() }
  })
})
