import { describe, expect, test } from "bun:test"
import { OptimizedBuffer, ResourceContext, RGBA } from "@opentui/core"

const RED = RGBA.fromInts(128, 48, 48)
const WHITE = RGBA.fromInts(255, 255, 255)
const TRANSPARENT = RGBA.fromValues(0, 0, 0, 0)

function cell(buffer: OptimizedBuffer, x: number) {
  return buffer.withBuffers(({ char, bg }) => ({ char: String.fromCodePoint(char[x] ?? 0), bgAlpha: bg[x * 4 + 3] }))
}

// OpaqueBox occludes overlays by direct-storing transparent space cells with
// setCell so the cells reach the wire as SGR 49 and macOS Terminal.app keeps
// native-drawing connected box glyphs. These tests pin the buffer semantics
// that mechanism depends on; if an OpenTUI pin bump changes them, occlusion
// silently breaks (drawText/fillRect alpha-blend, so a transparent clear
// through them is a no-op).
describe("OptimizedBuffer transparent-clear semantics", () => {
  test("only setCell clears a painted cell with transparency", () => {
    const owner = new ResourceContext({ objectCapacity: 4, renderCellsMax: 10 })
    try {
      const buffer = OptimizedBuffer.create(10, 1, "unicode", { owner })
      try {
        buffer.drawText("XXXXXXXXXX", 0, 0, WHITE, RED)
        buffer.drawText("  ", 0, 0, TRANSPARENT, TRANSPARENT)
        expect(cell(buffer, 0)).toEqual({ char: "X", bgAlpha: 255 })
        buffer.fillRect(2, 0, 2, 1, TRANSPARENT)
        expect(cell(buffer, 2)).toEqual({ char: "X", bgAlpha: 255 })
        buffer.setCell(4, 0, " ", TRANSPARENT, TRANSPARENT)
        expect(cell(buffer, 4)).toEqual({ char: " ", bgAlpha: 0 })
        expect(cell(buffer, 5)).toEqual({ char: "X", bgAlpha: 255 })
      } finally {
        buffer.destroy()
      }
    } finally {
      owner.destroy()
    }
  })
})
