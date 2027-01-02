/** @jsxImportSource @opentui/solid */

import { describe, expect, it } from "bun:test"
import { testRender } from "../../../../helpers/tui-render.js"
import { ThemeProvider } from "../../../../../src/tui/context/theme.js"
import { ModalFrame } from "../../../../../src/tui/components/modal/modal-frame.js"
import { ModalFooter } from "../../../../../src/tui/components/modal/modal-footer.js"
import { AUTH_CONTROL_COPY, AUTH_LIST_ACTION_COPY, MODAL_CONTROL_COPY, SESSION_CONTROL_COPY, SUBSCRIPTION_SPEND_CONSENT_COPY } from "../../../../../src/tui/components/modal/modal-copy.js"

const ROWS: readonly string[] = [
  ...Object.values(MODAL_CONTROL_COPY).flatMap((copy) => typeof copy === "object" && !Array.isArray(copy) ? Object.values(copy) : [...copy]),
  ...Object.values(AUTH_CONTROL_COPY),
  ...AUTH_LIST_ACTION_COPY,
  ...SESSION_CONTROL_COPY,
  SUBSCRIPTION_SPEND_CONSENT_COPY.questionControls,
]

describe("ModalFooter", () => {
  it("wraps every authored control row whole in a 40 column modal and cuts no key (PI-INTERACTION-192)", async () => {
    const rendered = await testRender(() => <ThemeProvider mode="dark">
      <ModalFrame title="Footer" width={40} onClose={() => {}}><ModalFooter rows={ROWS} align="left" /></ModalFrame>
    </ThemeProvider>, { width: 40, height: 4 * ROWS.length })
    try {
      await rendered.renderOnce()
      const lines = rendered.captureCharFrame().split("\n").map((line) => line.replace(/^│\s+|\s+│$/g, ""))
      expect(lines.filter((line) => line.includes("..."))).toEqual([])
      // A hint wider than the modal by itself, such as a sentence, breaks at its spaces.
      for (const hint of ROWS.flatMap((row) => row.split(/ · | {2,}/)).filter((part) => part.length <= 34)) expect({ hint, shown: lines.some((line) => line.includes(hint)) }).toEqual({ hint, shown: true })
      expect(lines.length).toBeGreaterThan(ROWS.length + 5)
    } finally {
      rendered.renderer.destroy()
    }
  })
})
