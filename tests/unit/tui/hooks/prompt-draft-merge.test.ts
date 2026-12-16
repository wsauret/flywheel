import { describe, expect, it } from "bun:test"
import { mergeComposerDrafts, replaceDraftMarker, type ComposerDraft } from "../../../../src/tui/components/composer/composer-draft.js"

function draft(text: string, overrides: Partial<ComposerDraft> = {}): ComposerDraft {
  return { text, pastes: [], attachments: [], ...overrides }
}

function image(marker: string, data = marker): ComposerDraft["attachments"][number] {
  return { marker, mediaType: "image/png", data }
}

describe("mergeComposerDrafts", () => {
  it("reserves destination pending image markers when merging ready images", () => {
    const merged = mergeComposerDrafts(draft("[Image #1]"), draft("[Image #1]", { attachments: [image("[Image #1]")] }))
    expect(merged.text).toBe("[Image #1]\n\n[Image #2]")
    expect(merged.attachments[0]?.marker).toBe("[Image #2]")
  })

  it("preserves collapsed text ranges when a failed image becomes a path", () => {
    const marker = "[Image #1]"
    const placeholder = "[Pasted 5 lines]"
    const input = draft(marker + placeholder, { pastes: [{ start: marker.length, end: marker.length + placeholder.length, text: "expanded" }] })
    const result = replaceDraftMarker(input, marker, "/long/image/path.png")
    expect(result.text.slice(result.pastes[0]?.start, result.pastes[0]?.end)).toBe(placeholder)
    expect(result.pastes[0]?.text).toBe("expanded")
  })

  it("renumbers colliding markers and preserves file names and image data", () => {
    const current = draft("mine [Image #2]", { attachments: [image("[Image #2]")] })
    const recalled = draft("theirs [File #1 notes.md] [Image #2]", { attachments: [
      { marker: "[File #1 notes.md]", mediaType: "text/markdown", data: "bm90ZXM=", name: "notes.md" },
      image("[Image #2]", "recalled-image"),
    ] })

    const merged = mergeComposerDrafts(current, recalled)

    expect(merged.text).toBe("mine [Image #2]\n\ntheirs [File #3 notes.md] [Image #4]")
    expect(merged.attachments).toEqual([
      image("[Image #2]"),
      { marker: "[File #3 notes.md]", mediaType: "text/markdown", data: "bm90ZXM=", name: "notes.md" },
      image("[Image #4]", "recalled-image"),
    ])
  })

  it("adds no separator when either side has no text", () => {
    expect(mergeComposerDrafts(draft(""), draft("recalled")).text).toBe("recalled")
    expect(mergeComposerDrafts(draft("typed"), draft("")).text).toBe("typed")
  })

  it("leaves current paste ranges in place and shifts recalled ranges past the separator", () => {
    const current = draft("see [Pasted 10 lines] now", { pastes: [{ start: 4, end: 21, text: "long paste" }] })
    const recalled = draft("keep [Pasted 3 lines] here", { pastes: [{ start: 5, end: 21, text: "recalled paste" }] })

    const merged = mergeComposerDrafts(current, recalled)
    expect(merged.pastes[0]).toEqual({ start: 4, end: 21, text: "long paste" })
    expect(merged.text.slice(4, 21)).toBe("[Pasted 10 lines]")
    const paste = merged.pastes[1]!
    expect(merged.text.slice(paste.start, paste.end)).toBe("[Pasted 3 lines]")
    expect(paste.text).toBe("recalled paste")
  })

  it("keeps recalled paste ranges aligned when renumbering widens a marker", () => {
    const current = draft("[Image #9]", { attachments: [image("[Image #9]")] })
    const recalled = draft("[Image #1] [Pasted 2 lines]", {
      pastes: [{ start: 11, end: 27, text: "recalled paste" }],
      attachments: [image("[Image #1]", "recalled-data")],
    })

    const merged = mergeComposerDrafts(current, recalled)

    expect(merged.text).toBe("[Image #9]\n\n[Image #10] [Pasted 2 lines]")
    const paste = merged.pastes[0]!
    expect(merged.text.slice(paste.start, paste.end)).toBe("[Pasted 2 lines]")
    expect(merged.attachments[1]?.marker).toBe("[Image #10]")
  })
})
