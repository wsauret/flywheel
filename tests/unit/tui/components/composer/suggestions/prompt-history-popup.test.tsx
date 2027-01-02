/** @jsxImportSource @opentui/solid */
import { describe, expect, it } from "bun:test"
import { testRender } from "../../../../../helpers/tui-render.js"
import { createComponent } from "solid-js/web"
import { createRoot } from "solid-js"
import { createComposerHistoryPopup, type ComposerHistoryPopupHook } from "../../../../../../src/tui/components/composer/suggestions/create-composer-history-popup.js"

const WIDTH = 40

async function renderPopup(entries: readonly string[]) {
  const [{ ComposerHistoryPopup }, { ThemeProvider }] = await Promise.all([
    import("../../../../../../src/tui/components/composer/suggestions/composer-history-popup.js"),
    import("../../../../../../src/tui/context/theme.js"),
  ])
  let hook!: ComposerHistoryPopupHook
  let disposeRoot!: () => void
  createRoot((dispose) => {
    disposeRoot = dispose
    hook = createComposerHistoryPopup({ entries: () => entries })
  })
  hook.open()
  const activations: number[] = []
  const result = await testRender(
    () => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(ComposerHistoryPopup, {
          history: hook,
          width: () => WIDTH,
          onActivate: (index: number) => { activations.push(index) },
        })
      },
    }),
    { width: WIDTH, height: 6 },
  )
  await result.renderOnce()
  return { result, hook, activations, dispose: disposeRoot }
}

describe("ComposerHistoryPopup", () => {
  it("highlights the newest entry and activates the pressed clipped row by index", async () => {
    const { result, activations, dispose } = await renderPopup(["oldest\n  entry", "x".repeat(WIDTH + 1), "newest entry"])
    try {
      const lines = result.captureCharFrame().split("\n")
      expect(lines[0]).toContain("oldest entry")
      expect(lines[1]).toMatch(/x+…/)
      expect(lines[2]).toContain("newest entry")
      const spans = result.captureSpans().lines.flatMap((line) => line.spans)
      const selected = spans.find((span) => span.text.includes("newest entry"))
      const unselected = spans.find((span) => span.text.includes("oldest entry"))
      expect(selected).toBeDefined()
      expect(unselected).toBeDefined()
      expect(selected?.fg).not.toEqual(unselected?.fg)

      await result.mockMouse.pressDown(2, 1)
      await result.mockMouse.release(2, 1)
      expect(activations).toEqual([1])
    } finally {
      result.renderer.destroy()
      dispose()
    }
  })
})
