/** @jsxImportSource @opentui/solid */
import { MouseButton, MouseEvent, type CliRenderer, type Renderable } from "@opentui/core"
import type { JSX } from "solid-js"

import type { TranscriptSelectionDrag } from "../../hooks/transcript/create-transcript-selection-drag.js"

/** The topmost element at a point, as the mouse finds it. */
function elementAt(element: Renderable, x: number, y: number): Renderable | undefined {
  const { screenX, screenY, width, height } = element
  if (!element.visible || x < screenX || y < screenY || x >= screenX + width || y >= screenY + height) return undefined
  // Of two siblings on one level, the later one lies on top.
  for (const child of element.getChildren().toReversed().toSorted((left, right) => right.zIndex - left.zIndex)) {
    const hit = elementAt(child, x, y)
    if (hit !== undefined) return hit
  }
  return element
}

/** Closes the list with a click beside it. A press and a release in one cell
 *  are a click. */
export function createDrawerDismissal(deps: {
  readonly renderer: Pick<CliRenderer, "startSelection">
  readonly selectionDrag: Pick<TranscriptSelectionDrag, "onMouseDown">
  readonly dismiss: () => void
}) {
  let pressed: MouseEvent | undefined
  const handlers = {
    onMouseDown(event: MouseEvent): void { pressed = event.button === MouseButton.LEFT ? event : undefined },
    onMouseUp(event: MouseEvent): void {
      const clicked = pressed?.x === event.x && pressed.y === event.y
      pressed = undefined
      if (clicked) deps.dismiss()
    },
  }

  /** Starts the selection of a drag where its press was. From the first drag
   *  on, the renderer looks past the element that took the press, so the
   *  selection then follows the text by itself. */
  function selectFrom(press: MouseEvent, under: Renderable): void {
    const { x, y } = press
    for (let element = elementAt(under, x, y); element !== undefined; element = element === under ? undefined : element.parent ?? undefined) {
      if (!element.selectable || !element.shouldStartSelection(x, y)) continue
      deps.renderer.startSelection(element, x, y)
      deps.selectionDrag.onMouseDown(new MouseEvent(element, press))
      return
    }
  }

  /** Lies unseen over the chat and takes the mouse before its controls, which
   *  act on the press, so that a click only closes the list. The wheel and a
   *  drag that selects text go on to what lies under it. */
  function Shield(props: { readonly under: Renderable | undefined; readonly left: number; readonly width: number; readonly height: number; readonly zIndex: number }): JSX.Element {
    return (
      <box position="absolute" top={0} left={props.left} width={props.width} height={props.height} zIndex={props.zIndex} {...handlers}
        onMouseDrag={() => {
          const press = pressed
          pressed = undefined
          if (press && props.under) selectFrom(press, props.under)
        }}
        onMouseScroll={(event) => { if (props.under) elementAt(props.under, event.x, event.y)?.processMouseEvent(event) }} />
    )
  }

  return { handlers, Shield }
}
