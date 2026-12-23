import { ScrollBoxRenderable, type Renderable } from "@opentui/core"
import { useRenderer } from "@opentui/solid"

/** Holds a row's body fetch until the row paints inside the viewport. Rows mount far outside it, so a body that the
 *  reader did not ask for by hand is fetched only once it can be seen. */
export function createVisibleFetch() {
  const renderer = useRenderer()
  let held: (() => void) | undefined
  function acquireVisible(this: Renderable) {
    if (!held || this.screenY >= renderer.height || this.screenY + this.height <= 0) return
    for (let parent = this.parent; parent; parent = parent.parent) {
      if (!(parent instanceof ScrollBoxRenderable)) continue
      const view = parent.viewport
      if (this.screenY >= view.screenY + view.height || this.screenY + this.height <= view.screenY) return
    }
    const fetch = held
    held = undefined
    fetch()
  }
  return {
    /** Replaces the held fetch. Undefined holds none. */
    hold: (fetch: (() => void) | undefined) => { held = fetch },
    observe: (row: Renderable) => { row.renderAfter = acquireVisible },
  }
}
