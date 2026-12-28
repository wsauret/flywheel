import { createEffect, createMemo, createSignal, on, onCleanup, type Accessor } from "solid-js"

import type { PickerRow } from "./picker-types.js"

/** Moves closer together than this are one run of the cursor. */
const RUN_MS = 150
/** How long the cursor stands on a row before a run counts as ended. */
const REST_MS = 90

/** The row whose chat shows beside the list. The first row after none, and the
 *  row of a single move, show at once. In a run of moves only the row where the
 *  cursor rests shows, so the rows that it passes reach no project. */
export function createRestingRow(cursorRow: Accessor<PickerRow | undefined>): Accessor<PickerRow | undefined> {
  const [restingId, setRestingId] = createSignal<string | undefined>()
  let movedAt = Number.NEGATIVE_INFINITY
  let timer: ReturnType<typeof setTimeout> | undefined
  createEffect(on(() => cursorRow()?.id, (id) => {
    clearTimeout(timer)
    const now = performance.now()
    const inRun = now - movedAt < RUN_MS
    // A closed list has no row, and no move to start a run with.
    movedAt = id === undefined ? Number.NEGATIVE_INFINITY : now
    if (inRun && id !== undefined) timer = setTimeout(() => setRestingId(id), REST_MS)
    else setRestingId(id)
  }))
  onCleanup(() => clearTimeout(timer))
  // The row that shows keeps its latest facts, also while the cursor runs on.
  return createMemo<PickerRow | undefined>((held) => {
    const row = cursorRow()
    if (row === undefined) return undefined
    return row.id === restingId() ? row : held
  })
}
