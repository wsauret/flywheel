/** @jsxImportSource @opentui/solid */

// eslint-disable-next-line no-restricted-imports -- boundary: the one renderer resize subscription that every reader of the terminal size shares
import { useTerminalDimensions } from "@opentui/solid"
import { createSimpleContext } from "./helper.js"

/** The terminal's size in cells, from the renderer's one resize listener.
 *  Every component that lays out against the terminal reads it here, so the
 *  renderer holds one listener however many dialogs and viewers are open, and
 *  never warns that its listeners leak. Under a `TerminalSizeScope` it is the
 *  part of the terminal that the session list leaves to the chat. */
export const { use: useTerminalSize, provider: TerminalSizeProvider, scope: TerminalSizeScope } = createSimpleContext({
  name: "TerminalSize",
  init: () => useTerminalDimensions(),
})
