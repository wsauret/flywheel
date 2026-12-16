import { expect, test } from "bun:test"

import { computeBackoffMs } from "../../../../src/infra/timing/backoff.js"

test("applies full jitter to an exponential window capped before sampling", () => {
  const options = { baseMs: 250, maxMs: 120_000, factor: 2 }
  const half = { ...options, random: () => 0.5 }
  expect(computeBackoffMs(0, half)).toBe(125)
  expect(computeBackoffMs(2, half)).toBe(500)
  expect(computeBackoffMs(100, half)).toBe(60_000)
  expect(computeBackoffMs(2, { ...options, random: () => 0 })).toBe(0)
})
