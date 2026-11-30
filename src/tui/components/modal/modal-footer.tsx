/** @jsxImportSource @opentui/solid */

import { createMemo, For } from "solid-js"
import { useTheme } from "@tui/context/theme"
import { wrapHintRows } from "@tui/terminal/hint-lines"
import { useModalContentWidth } from "./modal-frame.js"

/** The key hint rows of a modal. Each row that does not fit wraps whole hints
 *  at its separators onto more lines, so no key is cut (PI-INTERACTION-192).
 *  The rows wrap at `width` columns, by default the content width of the
 *  enclosing {@link ModalFrame}; a footer in a narrower pane passes its own.
 *  A footer whose rows follow the cursor passes `lines`, the most lines any
 *  of its rows take, and blank lines fill the rest, so it keeps its height
 *  (PI-INTERACTION-062). The footer never gives up lines to a body that
 *  shrinks to fit the screen. */
export function ModalFooter(props: { readonly rows: readonly string[]; readonly align?: "left" | "center"; readonly width?: number; readonly lines?: number }) {
  const { theme } = useTheme()
  const frameWidth = useModalContentWidth()
  const lines = createMemo(() => {
    const wrapped = wrapHintRows(props.rows, props.width ?? frameWidth())
    return [...wrapped, ...Array.from({ length: Math.max(0, (props.lines ?? 0) - wrapped.length) }, () => "")]
  })
  return (
    <box flexDirection="column" flexShrink={0} height={lines().length} alignItems={props.align === "left" ? "flex-start" : "center"}>
      <For each={lines()}>{(line) => <text fg={theme.textMuted} wrapMode="none">{line || " "}</text>}</For>
    </box>
  )
}
