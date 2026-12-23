import { describe, expect, it } from "bun:test"
import { ImageRenderable, type BaseRenderable } from "@opentui/core"
import { createSignal } from "solid-js"
import { mutationEvidenceFixture } from "../../../../../fixtures/mutation-evidence-fixture.js"
import type { ToolRenderEntry } from "../../../../../../src/tui/transcript/output-blocks/tool-entry-helpers.js"
import { createBlockDisclosureChannel } from "../../../../../../src/tui/context/transcript/block-disclosure.js"
import { twoColorPng } from "../../../../../helpers/image.js"
import { renderToolEntries, renderToolEntry, renderToolRun, type RenderToolEntryOptions } from "./_tool-entry-render.js"

const imagesUnder = (node: BaseRenderable): ImageRenderable[] => [...(node instanceof ImageRenderable ? [node] : []), ...node.getChildren().flatMap(imagesUnder)]

/** The images of the frame, once their bytes decode and lay out. */
async function loadedImages(result: Awaited<ReturnType<typeof renderToolEntry>>): Promise<ImageRenderable[]> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  const images = imagesUnder(result.renderer.root)
  await Promise.all(images.map((image) => image.loadPromise))
  await result.renderOnce()
  return images
}

// PI-INTERACTION-223
describe("images of a tool result", () => {
  it.each([
    ["a standalone row", (block: () => ToolRenderEntry, options: RenderToolEntryOptions) => renderToolEntry(block, options)],
    ["a row of a run", (block: () => ToolRenderEntry, options: RenderToolEntryOptions) => renderToolRun(() => ({
      kind: "toolRun", id: "tools:run", status: "completed", children: [block()], timestamp: 0, closed: false,
    }), options)],
  ])("preview in %s, which asks for their bytes only once it is open", async (_name, render) => {
    const closed: ToolRenderEntry = {
      kind: "tool", id: "shot", name: "capture", action: "shell_exec", presentation: { name: "Capture", detail: "home" }, timestamp: 0, status: "completed",
      imageCount: 1, imageText: "[image: shot.png]", content: "640x480",
    }
    const [block, setBlock] = createSignal(closed)
    const requested: string[] = []
    const result = await render(block, { width: 100, height: 24, onHydrateBody: (id) => {
      requested.push(id)
      setBlock({ ...closed, images: [{ mediaType: "image/png", data: twoColorPng(32, 16) }] })
    } })
    try {
      await result.renderOnce()
      await result.renderOnce()
      expect(requested).toEqual([])
      const line = result.captureCharFrame().split("\n").findIndex((text) => text.includes("Capture"))
      await result.mockMouse.click(6, line)
      await result.renderOnce()
      const images = await loadedImages(result)
      expect(requested).toEqual(["tool:shot"])
      expect(images.map((image) => image.image?.width)).toEqual([32])
      expect(images[0]?.height).toBeGreaterThan(0)
      const lines = result.captureCharFrame().split("\n")
      expect(lines.join("\n")).not.toContain("[image: shot.png]")
      expect(lines.findIndex((text) => text.includes("640x480"))).toBeGreaterThan(images[0]!.screenY)
    } finally { result.renderer.destroy() }
  })

  it("show at once in the row of a generated picture, until the reader closes it", async () => {
    const picture: ToolRenderEntry = {
      kind: "tool", id: "made", name: "generate_image", action: "file_write", presentation: { name: "Generate image", detail: "art/hero.png" }, timestamp: 0, status: "completed",
      imageCount: 1, images: [{ mediaType: "image/png", data: twoColorPng(32, 16) }],
    }
    const result = await renderToolEntry(() => picture, { width: 100, height: 24 })
    try {
      await result.renderOnce()
      await result.renderOnce()
      expect(imagesUnder(result.renderer.root)).toHaveLength(1)
      const line = result.captureCharFrame().split("\n").findIndex((text) => text.includes("Generate image"))
      await result.mockMouse.click(6, line)
      await result.renderOnce()
      expect(imagesUnder(result.renderer.root)).toHaveLength(0)
    } finally { result.renderer.destroy() }
  })

  it("stand above the plain result of a generated picture, whose row is no file change", async () => {
    // The tool's own evidence: the image module lands bytes, which have no text patch.
    const stored = await mutationEvidenceFixture([{ path: "art/boat.png", change: "added" }])
    expect(stored.entries).toMatchObject([{ kind: "applied", file: { change: "added", patch: { kind: "unavailable" } } }])
    const picture: ToolRenderEntry = {
      kind: "tool", id: "made", name: "generate_image", action: "file_write", presentation: { name: "Generate image", detail: "art/boat.png" }, timestamp: 0, status: "completed",
      content: "Saved art/boat.png (1024x1024)", mutationEvidence: stored.evidence, imageCount: 1, images: [{ mediaType: "image/png", data: twoColorPng(32, 16) }],
    }
    const result = await renderToolEntry(() => picture, { width: 100, height: 40, evidenceReader: stored.reader })
    try {
      for (let frame = 0; frame < 3; frame++) { await result.renderOnce(); await stored.settle() }
      const images = await loadedImages(result)
      const lines = result.captureCharFrame().split("\n")
      expect(lines.join("\n")).not.toContain("Change evidence is unavailable")
      const saved = lines.findIndex((text) => text.includes("Saved art/boat.png"))
      expect(lines[saved]?.trim()).toBe("Saved art/boat.png (1024x1024)")
      expect(lines.filter((text) => text.includes("boat.png"))).toHaveLength(2)
      expect(images[0]?.height).toBeGreaterThan(0)
      expect(images[0]!.screenY).toBeLessThan(saved)
    } finally { result.renderer.destroy() }
  })

  // PI-INTERACTION-217: nobody asked for a picture that is off screen.
  it("are fetched for a row that opens by itself only when it enters the view, and at once for a row that the reader opened", async () => {
    const above = Array.from({ length: 30 }, (_, index): ToolRenderEntry => ({
      kind: "tool", id: `above-${index}`, name: "capture", action: "shell_exec", presentation: { name: "Capture", detail: String(index) }, timestamp: 0, status: "completed",
    }))
    const picture: ToolRenderEntry = { kind: "tool", id: "made", name: "generate_image", action: "file_write", presentation: { name: "Generate image", detail: "art/boat.png" }, timestamp: 0, status: "completed", imageCount: 1, contentOmittedLines: 1 }
    for (const opened of [false, true]) {
      const requested: string[] = []
      const disclosure = createBlockDisclosureChannel()
      if (opened) disclosure.setDisclosure("tool:made#body", true)
      const result = await renderToolEntries([...above, picture], { width: 100, height: 10, scroll: true, disclosure, onHydrateBody: (id) => requested.push(id) })
      try {
        await result.renderOnce()
        await result.renderOnce()
        expect(requested).toEqual(opened ? ["tool:made"] : [])
        result.scrollTo(1000)
        await result.renderOnce()
        await result.renderOnce()
        expect(requested).toEqual(["tool:made"])
      } finally { result.renderer.destroy() }
    }
  })
})
