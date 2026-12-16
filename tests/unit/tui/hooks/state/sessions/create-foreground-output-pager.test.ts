import { describe, expect, it } from "bun:test"
import { createForegroundOutputPager } from "../../../../../../src/tui/hooks/state/sessions/create-foreground-output-pager.js"
import type { LoadDirection, LoadPageResult } from "../../../../../../src/tui/transcript/transcript-store/output-transcript-cache-types.js"

type DeferredPage = PromiseWithResolvers<LoadPageResult>

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

function pageAt(pages: readonly DeferredPage[], index: number): DeferredPage {
  const page = pages[index]
  if (!page) throw new Error(`missing deferred page ${index}`)
  return page
}

describe("createForegroundOutputPager", () => {
  it("serializes both directions per session without blocking another foreground session", async () => {
    let foregroundId = "s1"
    const failures: unknown[] = []
    const pages: DeferredPage[] = []
    const calls: Array<{ readonly sessionId: string; readonly direction: LoadDirection }> = []
    const pager = createForegroundOutputPager({
      foregroundId: () => foregroundId,
      transcriptCache: {
        loadPage: (sessionId, direction) => {
          calls.push({ sessionId, direction })
          const page = Promise.withResolvers<LoadPageResult>()
          pages.push(page)
          return page.promise
        },
      },
      onFailure: (_sessionId, error) => { failures.push(error) },
    })

    pager.pageForegroundOutput("older")
    pager.pageForegroundOutput("older")
    pager.pageForegroundOutput("newer")
    expect(calls).toEqual([{ sessionId: "s1", direction: "older" }])
    foregroundId = "s2"
    pager.pageForegroundOutput("newer")
    expect(calls).toEqual([
      { sessionId: "s1", direction: "older" },
      { sessionId: "s2", direction: "newer" },
    ])

    foregroundId = "s1"
    pageAt(pages, 0).resolve("loaded")
    await pageAt(pages, 0).promise
    await flushMicrotasks()

    expect(calls).toHaveLength(2)
    pager.pageForegroundOutput("newer")
    expect(calls[2]).toEqual({ sessionId: "s1", direction: "newer" })
    pageAt(pages, 2).resolve("loaded")
    pageAt(pages, 1).resolve("loaded")
    await Promise.all(pages.map(page => page.promise))
    await flushMicrotasks()
    expect(calls).toHaveLength(3)
    expect(failures).toEqual([])
  })

  it("releases the session after a skipped or failed page without replaying old observations", async () => {
    const pages: DeferredPage[] = []
    const calls: Array<{ readonly sessionId: string; readonly direction: LoadDirection }> = []
    const pager = createForegroundOutputPager({
      foregroundId: () => "s1",
      transcriptCache: {
        loadPage: (sessionId, direction) => {
          calls.push({ sessionId, direction })
          const page = Promise.withResolvers<LoadPageResult>()
          pages.push(page)
          return page.promise
        },
      },
      onFailure: (_sessionId, error) => { failures.push(error) },
    })
    const failures: unknown[] = []

    pager.pageForegroundOutput("older")
    pager.pageForegroundOutput("older")

    pageAt(pages, 0).resolve("skipped")
    await pageAt(pages, 0).promise
    await flushMicrotasks()
    expect(calls.length).toBe(1)

    // The caller that started a read hears its outcome; one that joined it hears nothing.
    const failing = pager.pageForegroundOutput("newer")
    expect(pager.pageForegroundOutput("newer")).toBeUndefined()
    const error = new Error("page failed")
    pageAt(pages, 1).reject(error)
    await expect(failing).rejects.toBe(error)
    await flushMicrotasks()
    await flushMicrotasks()
    expect(failures).toEqual([error])

    pager.pageForegroundOutput("older")
    pageAt(pages, 2).resolve("loaded")
    await pageAt(pages, 2).promise
    await flushMicrotasks()
    expect(calls.length).toBe(3)
  })
})
