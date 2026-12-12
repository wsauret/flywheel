/** @jsxImportSource @opentui/solid */

import { testRender as renderOpenTui } from "@opentui/solid"
import type { JSX } from "solid-js"
import { TerminalSizeProvider } from "../../src/tui/context/terminal-size.js"

/** OpenTUI's test render with the terminal size that the app provides above
 *  every surface, so a surface that lays out against the terminal renders as
 *  it does in the app. `node` mounts as a component, so the signals it reads
 *  while it builds are not tracked and never build it again. */
export const testRender = (node: () => JSX.Element, renderConfig?: Parameters<typeof renderOpenTui>[1]): ReturnType<typeof renderOpenTui> => {
  const Node = node
  return renderOpenTui(() => <TerminalSizeProvider><Node /></TerminalSizeProvider>, renderConfig)
}
