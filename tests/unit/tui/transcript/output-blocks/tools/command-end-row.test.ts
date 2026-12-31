import { expect, it } from "bun:test"
import { bashPresentation, renderBashRow } from "./_bash-row-render.js"

// PI-INTERACTION-140
it.each([["stopped", "Stopped"], ["cancelled", "Canceled"]] as const)("says how a background command was ended: %s", async (endedAs, label) => {
  const result = await renderBashRow({
    kind: "tool", id: "bash-row", name: "bash", action: "shell_exec", presentation: bashPresentation("sleep 45"),
    status: "completed", background: true, timestamp: 1, endedAt: 5, endedAs,
  })
  try {
    await result.renderOnce()
    expect(result.captureCharFrame()).toContain(`Bash sleep 45 · ${label}`)
  } finally { result.renderer.destroy() }
})
