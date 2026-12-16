import { expect, test } from "bun:test"

import { sparkline } from "../../../../../src/tui/components/charts/sparkline.js"

test("sparkline keeps column peaks over resets and distinguishes empty columns from resets", () => {
  const points = [
    { atMs: 0, fraction: 0 },
    { atMs: 10, fraction: 0.5 },
    { atMs: 20, fraction: 1 },
    { atMs: 21, fraction: 0.25 },
  ]
  expect(sparkline(points, [20, 30], 0, 50, 5)).toBe("▁▅█╎ ")
})
