import { describe, expect, it } from "bun:test"
import { createEffect, createRoot } from "solid-js"

import { createTerminalPlaces, tabKey } from "../../../../src/tui/terminal/terminal-places.js"
import { chat, opening, placed } from "../../../helpers/terminal-places.js"

const LEFT = "/scratch/left"
const RIGHT = "/scratch/right"

/** Two projects, the second a copy of the first, so both hold the chat `same`. */
function twoProjects() {
  const places = createTerminalPlaces({ front: placed(chat("same"), LEFT), tabs: [placed(chat("same"), LEFT), placed(chat("same"), RIGHT)] })
  return { places, left: places.placeOf(LEFT), right: places.placeOf(RIGHT) }
}

describe("the terminal's tabs and front", () => {
  it("keeps equal chat ids of two projects apart, and gives a project behind nothing in front", () => {
    createRoot((dispose) => {
      const { places, left, right } = twoProjects()
      expect([left.target(), right.target()]).toEqual([chat("same"), undefined])
      expect([left.isFront(), right.isFront()]).toEqual([true, false])

      right.setTarget(chat("same"))
      expect([left.target(), right.target()]).toEqual([undefined, chat("same")])
      expect(places.tabs()).toHaveLength(2)

      left.close("same")
      expect(places.tabs()).toEqual([placed(chat("same"), RIGHT)])
      expect(right.target()).toEqual(chat("same"))
      dispose()
    })
  })

  it("gives the chat in front a tab, and ignores a clear from a project behind", () => {
    createRoot((dispose) => {
      const { places, left, right } = twoProjects()
      right.setTarget(undefined)
      expect(places.front()).toEqual(placed(chat("same"), LEFT))
      right.setTarget(chat("new"))
      expect(right.targets()).toEqual([chat("same"), chat("new")])
      expect(left.targets()).toEqual([chat("same")])
      dispose()
    })
  })

  it("moves a tab across the tabs of another project, also while it opens", () => {
    createRoot((dispose) => {
      const { places, left } = twoProjects()
      left.open(opening("next"))
      places.reorder(tabKey(placed(opening("next"), LEFT)), tabKey(placed(chat("same"), RIGHT)))
      expect(places.tabs()).toEqual([placed(chat("same"), LEFT), placed(opening("next"), LEFT), placed(chat("same"), RIGHT)])
      places.reorder(tabKey(placed(chat("same"), LEFT)), null)
      expect(places.tabs().at(-1)).toEqual(placed(chat("same"), LEFT))
      dispose()
    })
  })

  it("closes what belongs to the project in front before the front leaves it, and not on a move inside the project", () => {
    createRoot((dispose) => {
      const { places, left, right } = twoProjects()
      const leaving: unknown[] = []
      places.onLeave(() => { leaving.push(places.front().project) })
      left.setTarget(chat("other"))
      expect(leaving).toEqual([])
      right.setTarget(chat("same"))
      expect(leaving).toEqual([LEFT])
      dispose()
    })
  })

  it("wakes no reader of a project for the moves inside another one", () => {
    let runs = 0
    const { places, dispose } = createRoot((disposeRoot) => {
      const both = twoProjects()
      createEffect(() => { both.right.target(); both.right.isFront(); both.right.targets(); runs += 1 })
      return { places: both.places, dispose: disposeRoot }
    })
    runs = 0
    for (let step = 0; step < 5; step++) places.setFront(placed(chat(`chat-${step}`), LEFT))
    expect(runs).toBe(0)
    dispose()
  })
})
