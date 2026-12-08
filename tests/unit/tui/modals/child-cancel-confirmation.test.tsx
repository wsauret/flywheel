/** @jsxImportSource @opentui/solid */
import { afterEach, expect, it } from "bun:test"
import { Show } from "solid-js"
import { testRender } from "@opentui/solid"
import { ThemeProvider } from "../../../../src/tui/context/theme.js"
import { createModalStack } from "../../../../src/tui/components/modal-stack.js"
import { confirmChildCancel } from "../../../../src/tui/modals/child-cancel-confirmation.js"

const renders: Awaited<ReturnType<typeof testRender>>[] = []
afterEach(() => { for (const render of renders.splice(0)) render.renderer.destroy() })

async function renderDialog(name: string) {
  const dialog = createModalStack()
  const answer = confirmChildCancel(dialog, name)
  const render = await testRender(() => <ThemeProvider mode="dark">
    <Show when={dialog.stack.at(-1)} keyed>{(entry) => typeof entry.element === "function" ? entry.element() : entry.element}</Show>
  </ThemeProvider>, { width: 80, height: 12 })
  renders.push(render)
  await render.flush()
  const press = async (label: string) => {
    const rows = render.captureCharFrame().split("\n")
    const y = rows.findIndex((row) => row.includes(label))
    await render.mockMouse.pressDown(rows[y]!.indexOf(label) + 1, y)
    await render.mockMouse.release(rows[y]!.indexOf(label) + 1, y)
  }
  return { dialog, answer, render, press }
}

it("asks before a child Cancel, says it is final, and answers only the person's choice", async () => {
  const declined = await renderDialog("Explorer")
  const frame = declined.render.captureCharFrame()
  expect(frame).toContain("Cancel Explorer?")
  expect(frame).toContain("Canceled work is final and cannot resume. Use Interrupt to pause it.")
  expect(frame).toMatch(/Cancel it y\s+Keep it esc/)
  await declined.press("Keep it")
  expect(await declined.answer).toBe(false)
  expect(declined.dialog.stack).toHaveLength(0)

  const confirmed = await renderDialog("Explorer")
  await confirmed.press("Cancel it")
  expect(await confirmed.answer).toBe(true)
  expect(confirmed.dialog.stack).toHaveLength(0)

  // A dialog that another overlay closes never cancels.
  const withdrawn = await renderDialog("Explorer")
  withdrawn.dialog.clear()
  expect(await withdrawn.answer).toBe(false)
})
