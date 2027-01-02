/** @jsxImportSource @opentui/solid */

import { expect } from "bun:test"
// oxlint-disable-next-line no-restricted-imports -- this helper wraps the renderer for every test
import { testRender as renderOpenTui } from "@opentui/solid"
import type { JSX } from "solid-js"
import { SPINNER_FRAMES } from "../../src/tui/components/activity/use-spinner-frame.js"
import { TerminalSizeProvider } from "../../src/tui/context/terminal-size.js"

export const spinnerPattern = new RegExp(`[${SPINNER_FRAMES.join("")}]`)

type TestRender = Awaited<ReturnType<typeof renderOpenTui>>

/** Waits for the frame that the renderer draws at this moment, if there is one. It starts no frame. */
async function frameInFlight(renderer: TestRender["renderer"]): Promise<void> {
  // @ts-expect-error -- boundary: OpenTUI exports no wait for only the frame in flight. Its own test render calls this private loop for that.
  if (renderer.getSchedulerState().isRendering) await renderer.loop(true)
}

/** A mouse whose every action returns with no frame in flight. A click and a
 *  drag take real time, in which the renderer starts a frame. OpenTUI refuses
 *  a capture during a frame (`OutputBusy`), so without this wait a capture
 *  after the action depends on how long the frame takes. */
function mouseBetweenFrames({ mockMouse, renderer }: TestRender): TestRender["mockMouse"] {
  const between = <Args extends unknown[]>(action: (...args: Args) => Promise<void>) => async (...args: Args): Promise<void> => {
    await action(...args)
    await frameInFlight(renderer)
  }
  return {
    ...mockMouse,
    moveTo: between(mockMouse.moveTo), click: between(mockMouse.click), doubleClick: between(mockMouse.doubleClick), pressDown: between(mockMouse.pressDown),
    release: between(mockMouse.release), drag: between(mockMouse.drag), scroll: between(mockMouse.scroll),
  }
}

/** OpenTUI's test render with the terminal size that the app provides above
 *  every surface, so a surface that lays out against the terminal renders as
 *  it does in the app. `node` mounts as a component, so the signals it reads
 *  while it builds are not tracked and never build it again. */
export const testRender = async (node: () => JSX.Element, renderConfig?: Parameters<typeof renderOpenTui>[1]): Promise<TestRender> => {
  const Node = node
  const render = await renderOpenTui(() => <TerminalSizeProvider><Node /></TerminalSizeProvider>, renderConfig)
  return { ...render, mockMouse: mouseBetweenFrames(render) }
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
