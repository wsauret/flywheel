/** @jsxImportSource @opentui/solid */

import { expect } from "bun:test"
import { testRender as renderOpenTui } from "@opentui/solid"
import type { JSX } from "solid-js"
import { SPINNER_FRAMES } from "../../src/tui/components/activity/use-spinner-frame.js"
import { TerminalSizeProvider } from "../../src/tui/context/terminal-size.js"

export const spinnerPattern = new RegExp(`[${SPINNER_FRAMES.join("")}]`)

/** OpenTUI's test render with the terminal size that the app provides above
 *  every surface, so a surface that lays out against the terminal renders as
 *  it does in the app. `node` mounts as a component, so the signals it reads
 *  while it builds are not tracked and never build it again. */
export const testRender = (node: () => JSX.Element, renderConfig?: Parameters<typeof renderOpenTui>[1]): ReturnType<typeof renderOpenTui> => {
  const Node = node
  return renderOpenTui(() => <TerminalSizeProvider><Node /></TerminalSizeProvider>, renderConfig)
}

/** A control can move under a stationary pointer on press. Paint before release to expose accidental text selection. */
export async function clickControl(result: Awaited<ReturnType<typeof testRender>>, x: number, y: number): Promise<void> {
  await result.mockMouse.pressDown(x, y)
  await result.renderOnce()
  const startedSelection = result.renderer.getSelection() !== null
  await result.mockMouse.release(x, y)
  await result.renderOnce()
  expect(result.renderer.getSelection()?.getSelectedText() ?? "").toBe("")
  expect(startedSelection).toBe(false)
}
