import { describe, expect, it } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import { projectFilesFrom } from "../../../helpers/project-files.js"
import { createMentionSuggestions } from "../../../../src/tui/components/composer/suggestions/create-mention-suggestions.js"

const ENTRIES = ["src/", "src/app/composer.tsx", "docs/my notes.md"]

const settle = async () => { await Bun.sleep(0); await Bun.sleep(1) }

function harness(initial: string) {
  const [text, setText] = createSignal(initial)
  const queries: string[] = []
  return createRoot((dispose) => {
    const hook = createMentionSuggestions({
      textBeforeCursor: text,
      inputText: text,
      cursorOffset: () => text().length,
      projectFiles: projectFilesFrom(async (query) => { queries.push(query); return ENTRIES }),
     
    })
    return { hook, setText, queries, dispose }
  })
}

describe("createMentionSuggestions", () => {
  it("starts each answer on its first file, and follows the file that the person chose before the answer", async () => {
    await createRoot(async (dispose) => {
      const [text, setText] = createSignal("@a")
      const answers = new Map([["a", ["one", "two", "three"]], ["ab", ["four", "one", "two"]], ["abc", ["five", "four"]]])
      const hook = createMentionSuggestions({ textBeforeCursor: text, inputText: text, cursorOffset: () => text().length, projectFiles: projectFilesFrom(async (query) => answers.get(query) ?? []) })
      try {
        await settle()
        setText("@ab")
        await settle()
        expect(hook.completedText()).toBe("@four ")
        setText("@a")
        await settle()
        setText("@ab")
        hook.moveSelection(1)
        expect(hook.matches()[hook.selectedIndex()]?.id).toBe("two")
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

  it("keeps the files of the earlier query while the next is read, picks none of them, and drops an answer that a second change overtook", async () => {
    await createRoot(async (dispose) => {
      const [text, setText] = createSignal("@a")
      const reads = new Map<string, PromiseWithResolvers<readonly string[]>>()
      const hook = createMentionSuggestions({
        textBeforeCursor: text, inputText: text, cursorOffset: () => text().length,
        projectFiles: projectFilesFrom((query) => { const read = Promise.withResolvers<readonly string[]>(); reads.set(query, read); return read.promise }),
      })
      const shown = () => hook.matches().map(({ id }) => id)
      try {
        await settle()
        reads.get("a")!.resolve(["alpha.ts", "apple.ts"])
        await settle()
        expect([hook.note(), hook.claim()]).toEqual([undefined, true])
        const rows = hook.matches()
        setText("@am")
        // The wait starts with the key, before the read goes out.
        expect([hook.matches(), hook.visible(), hook.note(), hook.claim(), hook.claim(1), hook.completedText()]).toEqual([rows, true, "Updating...", false, false, undefined])
        await settle()
        setText("@amp")
        await settle()
        reads.get("am")!.resolve(["amber.ts"])
        await settle()
        expect([shown(), hook.claim()]).toEqual([["alpha.ts", "apple.ts"], false])
        reads.get("amp")!.resolve(["ample.ts"])
        await settle()
        expect([shown(), hook.note(), hook.claim(), hook.completedText()]).toEqual([["ample.ts"], undefined, true, "@ample.ts "])
      } finally { dispose() }
    })
  })

  it("replaces the earlier files with the reason when the next query fails, and reads it again on Retry", async () => {
    await createRoot(async (dispose) => {
      const [text, setText] = createSignal("@a")
      let fails = true
      const hook = createMentionSuggestions({
        textBeforeCursor: text, inputText: text, cursorOffset: () => text().length,
        projectFiles: projectFilesFrom(async (query) => { if (query === "ab" && fails) throw new Error("disk is gone"); return [`${query}.ts`] }),
      })
      try {
        await settle()
        setText("@ab")
        await settle()
        expect([hook.matches(), hook.visible(), hook.placeholder()?.text, hook.claim(), hook.completedText()]).toEqual([[], true, "Could not list files: disk is gone", false, undefined])
        setText("no mention")
        expect([hook.visible(), hook.placeholder()]).toEqual([false, undefined])
        setText("@ab")
        await settle()
        fails = false
        hook.placeholder()?.retry?.()
        expect([hook.visible(), hook.placeholder()]).toEqual([true, { text: "Finding files..." }])
        await settle()
        expect([hook.placeholder(), hook.completedText()]).toEqual([undefined, "@ab.ts "])
      } finally { dispose() }
    })
  })
})
