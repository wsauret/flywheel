import { createMemo, type Accessor } from "solid-js"

import type { RowMark } from "../../../../src/protocol/client/session/row-marks.js"

/** A row of the header's More menu that acts. */
export interface HeaderAction {
  /** Identifies the row while the place shows, so an update keeps its node. */
  readonly id: string
  /** A decorative sign before the label. */
  readonly glyph?: string
  readonly label: string
  readonly value?: string | undefined
  /** Keeps the menu open after the press, for an action that a person repeats. */
  readonly staysOpen?: boolean
  /** Relative navigation acts on the latest choice, not the readings on screen. */
  readonly relative?: boolean
  readonly run: () => void
}

/** A line of the header's More menu that only informs. */
export interface HeaderFact {
  readonly id: string
  readonly label: string
  readonly text: string
}

/** A value of the header that follows the selected session. While the place is `updating`, the last value stays, because
 *  it is of the session that the place still names. */
export function keptWithPlace<Value>(place: Accessor<HeaderPlace | undefined>, read: Accessor<Value>): Accessor<Value> {
  const kept = createMemo<{ readonly value: Value } | undefined>((last) => last && place()?.updating ? last : { value: read() }, undefined, { equals: (left, right) => left?.value === right?.value })
  return () => kept()!.value
}

/** A module's view of a session, as the session header of a narrow pane shows
 *  it. A wide pane has room for the module's own `header` instead. */
export interface HeaderPlace {
  /** Stays the same while the person moves inside the place, such as from one
   *  agent of a workflow to the next, so an open More menu stays open. */
  readonly id: string
  /** The name of what the place shows. Absent while the module does not know it. */
  readonly title?: string
  /** Present while the place still shows what the person moved away from,
   *  because the next thing is not read yet. The header then keeps the mark,
   *  the location, and the readings that it drew with this name, marks them,
   *  and holds actions on those readings. */
  readonly updating?: true
  /** Present when what the place shows has no session. The header then draws
   *  this mark, and none of the readings of the session selected under it. */
  readonly sessionless?: { readonly mark: RowMark | undefined }
  /** The way back in place of the header's own. The label names its destination. */
  readonly back: { readonly label: string; readonly run: () => void }
  /** The first rows of the More menu. */
  readonly actions: readonly HeaderAction[]
  /** The facts that the More menu shows above the session's location. */
  readonly facts: readonly HeaderFact[]
}
