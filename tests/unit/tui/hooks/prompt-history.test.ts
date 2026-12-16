import { describe, it, expect, mock } from "bun:test"
import { createPromptHistory } from "../../../../src/tui/components/composer/create-composer-history.js"

describe("createPromptHistory", () => {
  it("preserves loaded history and batches only trimmed, nonblank, nonrepeated prompts", async () => {
    const appends: (readonly string[])[] = []
    const rewrites: (readonly string[])[] = []
    const history = createPromptHistory(["old1", "old2"], {
      append: async (lines) => { appends.push(lines) },
      rewrite: async (entries) => { rewrites.push(entries) },
    })
    try {
      const before = history.entries()
      await history.flush()
      expect(appends).toEqual([])
      expect(rewrites).toEqual([])
      history.add("  a  ")
      history.add("a")
      history.add(" \t\n")
      history.add("b")
      expect(before).toEqual(["old1", "old2"])
      expect(history.entries()).toEqual(["old1", "old2", "a", "b"])
      await history.flush()
      expect(appends).toEqual([["a", "b"]])
      expect(rewrites).toEqual([])
    } finally {
      history.dispose()
    }
  })

  it("rewrites only the newest 500 prompts when the next prompt exceeds the cap", async () => {
    const initial = Array.from({ length: 500 }, (_, i) => `entry-${i}`)
    const append = mock(async () => {})
    const rewrite = mock(async (_entries: readonly string[]) => {})
    const history = createPromptHistory(initial, { append, rewrite })
    try {
      history.add("new")
      await history.flush()
      expect(append).not.toHaveBeenCalled()
      expect(rewrite).toHaveBeenCalledTimes(1)
      expect(rewrite).toHaveBeenCalledWith([...initial.slice(1), "new"])
    } finally {
      history.dispose()
    }
  })

  it("does not append entries already persisted by an in-flight write", async () => {
    const first = Promise.withResolvers<void>()
    const appends: (readonly string[])[] = []
    const history = createPromptHistory([], {
      append: async (lines) => {
        appends.push(lines)
        if (appends.length === 1) await first.promise
      },
      rewrite: async () => {},
    })
    try {
      history.add("a")
      const writing = history.flush()
      expect(appends).toEqual([["a"]])
      history.add("b")
      const queued = history.flush()
      first.resolve()
      await Promise.all([writing, queued])
      expect(appends).toEqual([["a"], ["b"]])
    } finally {
      history.dispose()
    }
  })
})
