import type { Accessor, JSX } from "solid-js"

import { hold, IDLE, READING, type Held } from "../../../../../src/protocol/runtime/reading.js"
import { ReadingView } from "../sheet.js"

/** Draws a module view that the page follows. Its monitor reads again by itself, so the view is here or still being
 *  read, and there is nothing to retry. */
export function ModuleView<View>(props: { readonly of: View | null | undefined; readonly children: (view: Accessor<View>) => JSX.Element }) {
  const held = (): Held<View> => props.of === null || props.of === undefined ? READING : hold<View>(IDLE, "page", { kind: "ready", value: props.of })
  return <ReadingView of={held()} what="the view" onRetry={() => {}}>{props.children}</ReadingView>
}
