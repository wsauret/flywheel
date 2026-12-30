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
  it("starts each answer on its first file, and follows the file that the person chose before the answer", async () => {
    await createRoot(async (dispose) => {
      const [text, setText] = createSignal("@a")
      const answers = new Map([["a", ["one", "two", "three"]], ["ab", ["four", "one", "two"]], ["abc", ["five", "four"]]])
      const hook = createMentionSuggestions({ textBeforeCursor: text, inputText: text, cursorOffset: () => text().length, projectFiles: async (query) => (answers.get(query) ?? []).map((path) => ({ path, directory: false })), debounceMs: 0 })
      try {
        await settle()
        setText("@ab")
        await settle()
        expect(hook.completedText()).toBe("@four ")
        setText("@a")
        await settle()
        setText("@ab")
        hook.moveSelection(1)
        expect(hook.completedText()).toBe("@two ")
        await settle()
        expect(hook.completedText()).toBe("@two ")
        hook.moveSelection(1)
        setText("@abc")
        await settle()
        expect(hook.completedText()).toBe("@five ")
      } finally { dispose() }
    })
  })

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
