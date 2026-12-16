import { describe, expect, it } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import type { ProjectFileEntry } from "../../../../src/protocol/transcript/transcript-protocol-types.js"
import { createMentionSuggestions } from "../../../../src/tui/components/composer/suggestions/create-mention-suggestions.js"

const ENTRIES: ProjectFileEntry[] = [
  { path: "src", directory: true },
  { path: "src/app/composer.tsx", directory: false },
  { path: "docs/my notes.md", directory: false },
]

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

function harness(initial: string) {
  const [text, setText] = createSignal(initial)
  const queries: string[] = []
  return createRoot((dispose) => {
    const hook = createMentionSuggestions({
      textBeforeCursor: text,
      inputText: text,
      cursorOffset: () => text().length,
      projectFiles: async (query) => { queries.push(query); return ENTRIES },
      debounceMs: 0,
    })
    return { hook, setText, queries, dispose }
  })
}

describe("createMentionSuggestions", () => {
  it("ignores email, completes file and directory mentions, and dismisses only the current token", async () => {
    const { hook, queries, setText, dispose } = harness("mail me@example.com")
    try {
      expect(hook.visible()).toBe(false)
      await settle()
      expect(queries).toEqual([])
      setText("look at @comp")
      expect(hook.visible()).toBe(false)
      await settle()
      expect(queries).toEqual(["comp"])
      expect(hook.visible()).toBe(true)
      expect(hook.matches().map((row) => [row.value, row.description])).toEqual([
        ["@src/", "src"],
        ["@composer.tsx", "src/app/composer.tsx"],
        ["@my notes.md", "docs/my notes.md"],
      ])
      expect(hook.completedText()).toBe("look at @src/")
      hook.moveSelection(1)
      expect(hook.completedText()).toBe("look at @src/app/composer.tsx ")
      hook.moveSelection(1)
      expect(hook.completedText()).toBe('look at @"docs/my notes.md" ')

      hook.dismiss()
      expect(hook.visible()).toBe(false)
      setText("look at @comp/")
      expect(hook.visible()).toBe(true)
    } finally { dispose() }
  })
})
