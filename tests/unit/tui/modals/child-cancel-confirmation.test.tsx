/** @jsxImportSource @opentui/solid */
import { afterEach, expect, it } from "bun:test"
import { Show } from "solid-js"
import { testRender } from "../../../helpers/tui-render.js"
import { ThemeProvider, useTheme } from "../../../../src/tui/context/theme.js"
import { BOLD } from "../../../../src/tui/terminal/text-attributes.js"
import { createModalStack } from "../../../../src/tui/components/modal-stack.js"
import { confirmChildCancel } from "../../../../src/tui/modals/child-cancel-confirmation.js"

const renders: Awaited<ReturnType<typeof testRender>>[] = []
afterEach(() => { for (const render of renders.splice(0)) render.renderer.destroy() })

async function renderDialog(name: string, width = 80, kind: "subagent" | "workflow" = "subagent") {
  const dialog = createModalStack()
  const answer = confirmChildCancel(dialog, name, { kind, interruptible: true })
  let colors: ReturnType<typeof useTheme>["theme"] | undefined
  function Top() {
    colors = useTheme().theme
    return <Show when={dialog.stack.at(-1)} keyed>{(entry) => typeof entry.element === "function" ? entry.element() : entry.element}</Show>
  }
  const render = await testRender(() => <ThemeProvider mode="dark"><Top /></ThemeProvider>, { width, height: 16 })
  renders.push(render)
  await render.flush()
  const press = async (label: string) => {
    const rows = render.captureCharFrame().split("\n")
    const y = rows.findIndex((row) => row.includes(label))
    await render.mockMouse.pressDown(rows[y]!.indexOf(label) + 1, y)
    await render.mockMouse.release(rows[y]!.indexOf(label) + 1, y)
  }
  const span = (label: string) => {
    const found = render.captureSpans().lines.flatMap((line) => line.spans).find((item) => item.text.includes(label))
    if (!found) throw new Error(`${label} was not rendered`)
    return found
  }
  return { dialog, answer, render, press, span, colors: () => colors! }
}

it("asks before a child Cancel, says it is final, and answers only the person's choice", async () => {
  const declined = await renderDialog("Explorer")
  const frame = declined.render.captureCharFrame()
  expect(frame).toContain("Cancel Explorer?")
  expect(frame).toContain("Canceled work is final and cannot resume. Use Interrupt to pause it.")
  expect(frame).toMatch(/Cancel agent y\s+Keep agent esc/)
  // The terminal's convention for a question that a key answers, such as
  // Disconnect or Remove local server: the confirming action is the primary
  // bold button with its key, and the keeping action is muted on esc.
  const theme = declined.colors()
  expect(declined.span("Cancel agent").fg.equals(theme.primary)).toBe(true)
  expect(declined.span("Cancel agent").attributes & BOLD).toBe(BOLD)
  expect(declined.span("Keep agent").fg.equals(theme.textMuted)).toBe(true)
  expect(declined.span("Keep agent").attributes & BOLD).toBe(0)
  declined.dialog.stack.at(-1)?.onKey?.({ name: "return" })
  expect(declined.dialog.stack).toHaveLength(1)
  await declined.press("Keep agent")
  expect(await declined.answer).toBe(false)
  expect(declined.dialog.stack).toHaveLength(0)

  const confirmed = await renderDialog("Review", 40, "workflow")
  expect(confirmed.render.captureCharFrame()).toContain("Keep workflow esc")
  await confirmed.press("Cancel workflow")
  expect(await confirmed.answer).toBe(true)
  expect(confirmed.dialog.stack).toHaveLength(0)

  // A dialog that another overlay closes never cancels.
  const dialog = createModalStack()
  const withdrawn = confirmChildCancel(dialog, "Explorer")
  dialog.clear()
  expect(await withdrawn).toBe(false)
})
