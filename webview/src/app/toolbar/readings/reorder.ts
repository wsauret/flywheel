import { batch, createComputed, createMemo, createSignal, type Accessor } from "solid-js"

import { changeHeaderChoice } from "../../../../../src/protocol/client/session/header/header-choice.js"

/** How far the pointer travels before a press becomes a drag. */
const DRAG_PX = 4

interface Held {
  readonly id: string
  /** The entry that the held one is in front of, or null at the end. */
  readonly before: string | null
}

/** Reorders the entries of one row or column with a pointer.
 *
 *  While a drag runs, only the CSS `order` of the entries changes. Their nodes
 *  stay where they are, because a browser ends the touch of a node that moves.
 *  The release reports the move once, and a press without a drag stays a click.
 *  While `waiting`, no drag starts, and one that runs ends without a move. */
export function createReorder(options: {
  readonly axis: "x" | "y"
  readonly ids: Accessor<readonly string[]>
  /** The element of an entry on screen, or undefined for one that does not show. */
  readonly element: (id: string) => HTMLElement | undefined
  readonly waiting: Accessor<boolean>
  readonly move: (id: string, before: string | null) => void
}) {
  const { axis, ids, element, waiting, move } = options
  const [held, setHeld] = createSignal<Held | undefined>(undefined, { equals: (left, right) => left?.id === right?.id && left?.before === right?.before })
  const placed = createMemo(() => { const drag = held(); return drag && changeHeaderChoice(ids(), { kind: "move", ...drag }) })
  let press: { readonly id: string; readonly pointerId: number; readonly x: number; readonly y: number } | undefined
  let dragged = false

  /** The entry that `id` lands in front of when it is dropped at `at`: the
   *  first whose middle lies past the pointer. After the last one on screen,
   *  it still lands in front of the entries that do not show. */
  const landing = (id: string, at: number): string | null => {
    const rest = ids().filter((candidate) => candidate !== id)
    let after = ids().indexOf(id) - 1
    for (const [index, candidate] of rest.entries()) {
      const box = element(candidate)?.getBoundingClientRect()
      if (box === undefined) continue
      if (at < (axis === "x" ? box.left + box.right : box.top + box.bottom) / 2) return candidate
      after = index
    }
    return rest[after + 1] ?? null
  }
  const end = () => { press = undefined; setHeld(undefined) }
  createComputed(() => { if (waiting()) end() })

  return {
    /** Arms a drag of `id`, on what the person takes hold of. */
    press: (id: string, event: PointerEvent) => {
      if (waiting() || event.button !== 0 || held() !== undefined) return
      press = { id, pointerId: event.pointerId, x: event.clientX, y: event.clientY }
    },
    /** For the element that holds every entry. */
    list: {
      // Every pointer starts anew here, also a finger that no caller arms.
      onPointerDown: () => { dragged = false },
      onPointerMove: (event: PointerEvent & { readonly currentTarget: HTMLElement }) => {
        if (press === undefined || event.pointerId !== press.pointerId) return
        // The button came up outside the list before the drag began.
        if (event.buttons === 0) { end(); return }
        if (held() === undefined) {
          if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < DRAG_PX) return
          event.currentTarget.setPointerCapture(event.pointerId)
          // Set here and not at the release, because a drag that a wait ended must not become a click.
          dragged = true
        }
        setHeld({ id: press.id, before: landing(press.id, axis === "x" ? event.clientX : event.clientY) })
      },
      onPointerUp: (event: PointerEvent) => {
        if (event.pointerId !== press?.pointerId) return
        const drag = held()
        batch(() => {
          end()
          if (drag !== undefined) move(drag.id, drag.before)
        })
      },
      onPointerCancel: (event: PointerEvent) => { if (event.pointerId === press?.pointerId) end() },
    },
    /** Drops the drag that runs, or the one that a press armed. */
    cancel: end,
    /** Whether `event` is the click that a browser adds to the end of a drag. A key press has no detail. */
    endsDrag: (event: MouseEvent) => dragged && event.detail !== 0,
    held: (id: string) => held()?.id === id,
    /** The place of `id` while a drag runs, for its `order` style. An entry that the drag cannot move has none. */
    order: (id: string) => { const at = placed()?.indexOf(id); return at === -1 ? undefined : at },
  }
}
