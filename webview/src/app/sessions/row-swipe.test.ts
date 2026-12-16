import assert from "node:assert/strict"
import { describe, test } from "node:test"

import { rowReveal, rowSettlesOpen, rowSwipeOwns } from "./row-swipe.js"

describe("row reveal", () => {
  test("dragging opens and closes by the distance moved without passing the closed edge", () => {
    assert.equal(rowReveal(-40, 0, 120), 40)
    assert.equal(rowReveal(50, 120, 120), 70)
    assert.equal(rowReveal(200, 120, 120), 0)
  })
  test("travel past the tray resists rather than stopping", () => {
    const past = rowReveal(-220, 0, 120)
    assert.ok(past > 120)
    assert.ok(past < 220)
  })
})

describe("row swipe ownership", () => {
  test("a closed row takes only a leftward swipe, an open row can close", () => {
    assert.equal(rowSwipeOwns(-12, 0), true)
    assert.equal(rowSwipeOwns(12, 0), false)
    assert.equal(rowSwipeOwns(12, 120), true)
  })
})

describe("row settling", () => {
  test("a slow drag settles by where it stopped", () => {
    assert.equal(rowSettlesOpen(60, 120, 0), true)
    assert.equal(rowSettlesOpen(59, 120, 0), false)
  })
  test("a quick flick settles the way it went", () => {
    assert.equal(rowSettlesOpen(20, 120, 0.3), true)
    assert.equal(rowSettlesOpen(110, 120, -0.3), false)
  })
})
