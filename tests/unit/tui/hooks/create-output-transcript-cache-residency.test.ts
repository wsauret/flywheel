import { describe, expect, it } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import type { ChatInput } from "../../../../src/infra/substrate/events/chat-input.js"
import { createChatSubmissions } from "../../../../src/protocol/client/chat/chat-submissions.js"
import { createOutputTranscriptCache } from "../../../../src/tui/transcript/transcript-store/create-output-transcript-cache.js"
import { runtimeQuery } from "../../../helpers/runtime-dispatch.js"
import { tailWindow } from "../../../helpers/runtime-views.js"
import { content, fakeRuntimeClient, flushRecovery, liveView, rangeOk, seedComplete, textBlock, toolEntry } from "./_output-transcript-cache-fixtures.js"
import type { FrontendOutputBlock } from "../../../../src/protocol/runtime/app-service-types.js"
import type { OutputView } from "../../../../src/protocol/transcript/output-protocol-types.js"

function outputView(cache: ReturnType<typeof createOutputTranscriptCache>, id: string): OutputView {
  const view = cache.view(id)
  if (!view) throw new Error(`no output view for ${id}`)
  return view
}

// Residency policy: mounted surfaces retain their sessions and the open
// inflight doubles as the cursor probe. Splice admission is structural (absolute span
// plus anchor identity), owned by the cache tests; tokens are range-snapshot
// provenance and never gate residency.
describe("createOutputTranscriptCache (residency and fetch dedupe)", () => {
  it("reads no closed tool bodies and loads both fields once for the requested nested occurrence", async () => {
    await createRoot(async (dispose) => {
      const blocks = Array.from({ length: 25 }, (_, i) => ({
        ...toolEntry(`child#${i}`), invocationBodyOmittedBytes: 5, contentOmittedLines: 1,
      }))
      const fake = fakeRuntimeClient({ s1: blocks })
      const reads: string[] = []
      const invocationBody = { content: "café", filetype: "text", presentation: "disclosure" as const }
      const query = runtimeQuery({
        outputBlockBody: ({ request }) => {
          reads.push(request.blockId)
          return { blockId: request.blockId, invocationBody, content: "result" }
        },
      }, fake.client.query)
      const cache = createOutputTranscriptCache({ appService: { ...fake.client, query } })
      await cache.open("s1")
      expect(reads).toEqual([])
      const view = cache.bindSession(() => "s1")
      view.hydrateBlockBody("tool:child#2")
      await flushRecovery()
      view.hydrateBlockBody("tool:child#2")
      expect(reads).toEqual(["tool:child#2"])
      expect(cache.visibleRange("s1")?.blocks[2]).toEqual({ ...toolEntry("child#2"), invocationBody, content: "result" })
      dispose()
    })
  })

  it("keeps small live output through a reread that leaves it out, and still reads the row's own body", async () => {
    await createRoot(async (dispose) => {
      const live = { ...toolEntry("command"), content: "one\ntwo" }
      const rows: FrontendOutputBlock[] = [live]
      const fake = fakeRuntimeClient({ s1: rows })
      const reads: string[] = []
      const query = runtimeQuery({
        // Cloned as the wire does, because the client keeps and edits the blocks that it receives.
        outputWindow: () => tailWindow(structuredClone(rows)),
        outputBlockBody: ({ request }) => { reads.push(request.blockId); return { blockId: request.blockId, content: "one\ntwo, complete" } },
      }, fake.client.query)
      const cache = createOutputTranscriptCache({ appService: { ...fake.client, query } })
      try {
        await cache.open("s1")
        expect(cache.visibleRange("s1")?.blocks).toEqual([live])
        rows[0] = { ...toolEntry("command"), contentOmittedLines: 2 }
        await cache.refresh("s1")
        await flushRecovery()
        // The marker stays, because an opened row asks for its body by it.
        expect(cache.visibleRange("s1")?.blocks).toEqual([{ ...live, contentOmittedLines: 2 }])
        cache.bindSession(() => "s1").hydrateBlockBody("tool:command")
        await flushRecovery()
        expect(reads).toEqual(["tool:command"])
        expect(cache.visibleRange("s1")?.blocks).toEqual([{ ...live, content: "one\ntwo, complete" }])
      } finally { dispose() }
    })
  })

  it("a mount retains and opens each session it shows, follows its reactivation, and releases only its own retention", async () => {
    await createRoot(async (dispose) => {
      const fake = fakeRuntimeClient({ parent: [textBlock("p", "parent")], child: [textBlock("c", "child")], other: [textBlock("o", "other")] })
      const cache = createOutputTranscriptCache({ appService: fake.client, now: () => 1000, maxSessions: 1 })
      const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
      const [shown, setShown] = createSignal("parent")
      const [lifecycleActive, setLifecycleActive] = createSignal(false)
      const hydrated: string[] = []
      const surface = createRoot((disposeMount) => {
        const mounted = cache.mount({ sessionId: shown, live: () => false, lifecycleActive, hydrateToHead: async (id) => { hydrated.push(id) }, onFailure: (_id, cause) => { throw cause } })
        return { mounted, disposeMount }
      })
      await settle()
      expect(surface.mounted.outputView()?.blocks.map(content)).toEqual(["parent"])
      expect(surface.mounted.view.visibleRange()?.blocks.map(content)).toEqual(["parent"])
      expect(hydrated).toEqual(["parent"])
      // A shown session's streaming deltas land at the next output frame.
      const frame = () => new Promise((resolve) => setTimeout(resolve, 20))
      fake.liveDelta("parent", { blocks: [], streamingOutputChars: 7 })
      await frame()
      expect(surface.mounted.streamingOutputChars()).toBe(7)

      setShown("child")
      await settle()
      expect(cache.visibleRange("parent")).toBeUndefined()
      expect(surface.mounted.outputView()?.blocks.map(content)).toEqual(["child"])
      expect(hydrated).toEqual(["parent", "child"])
      // The shown session's count, never the session shown before it.
      expect(surface.mounted.streamingOutputChars()).toBe(0)
      fake.liveDelta("child", { blocks: [], streamingOutputChars: 3 })
      await frame()
      expect(surface.mounted.streamingOutputChars()).toBe(3)

      const reads = fake.outputWindowCalls()
      setLifecycleActive(true)
      await settle()
      expect(fake.outputWindowCalls()).toBe(reads + 1)

      await cache.open("other")
      expect(cache.visibleRange("child")).toBeDefined()
      surface.disposeMount()
      await cache.open("other")
      expect(cache.visibleRange("child")).toBeUndefined()
      dispose()
    })
  })

  it("keeps every active session resident and evicts inactive sessions first", async () => {
    await createRoot(async (dispose) => {
      const fake = fakeRuntimeClient()
      let now = 1000
      const cache = createOutputTranscriptCache({ appService: fake.client, now: () => now, maxSessions: 2, activeSessions: () => new Set(["s1"]) })
      await seedComplete(cache, fake, "s1")
      await seedComplete(cache, fake, "s2")
      await seedComplete(cache, fake, "s3")

      // Over the floor by one: the inactive s2 leaves before the older but active s1.
      expect(cache.visibleRange("s1")).toBeDefined()
      expect(cache.visibleRange("s2")).toBeUndefined()
      expect(cache.visibleRange("s3")).toBeDefined()
      const before = cache.visibleRange("s1")
      now += 21 * 60 * 1000
      cache.ensure("s3")
      expect(cache.visibleRange("s1")).toBe(before)
      expect(cache.residentSessionIds()).toContain("s1")
      dispose()
    })
  })

  it("confirms hidden message delivery while deferring presentation until a surface retains it", async () => {
    await createRoot(async (dispose) => {
      const fake = fakeRuntimeClient()
      let submitted: ChatInput | undefined
      const submissions = createChatSubmissions({
        lanes: { onLane: () => () => {} },
        dispatch: async (_id, input) => { submitted = input; return { ok: true } },
      })
      const cache = createOutputTranscriptCache({ appService: fake.client, now: () => 1000, onBlocksAdopted: submissions.observe })
      const shown = cache.retain("s1")
      let reshown: ReturnType<typeof cache.retain> | undefined
      try {
        await fake.live(cache, "s1", liveView([textBlock("t1", "one")]))
        await submissions.send("s1", { text: "continue" })
        expect(submissions.pending("s1")).toHaveLength(1)
        expect(submitted?.submissionIds).toHaveLength(1)
        shown.release()

        const delivered: FrontendOutputBlock = {
          kind: "userMessage", id: "delivered", content: "continue", timestamp: 2,
          pending: false, injected: false, submissionIds: submitted?.submissionIds,
        }
        await fake.live(cache, "s1", liveView([textBlock("t1", "one"), delivered]))
        expect(outputView(cache, "s1").blocks.map(content)).toEqual(["one"])
        expect(submissions.pending("s1")).toHaveLength(0)

        reshown = cache.retain("s1")
        expect(outputView(cache, "s1").blocks.map(content)).toEqual(["one", "continue"])
        expect(outputView(cache, "s1").blocks[1]).toMatchObject({ pending: false })
        expect(submissions.pending("s1")).toHaveLength(0)
      } finally {
        reshown?.release()
        shown.release()
        submissions.dispose()
        dispose()
      }
    })
  })

  it("restores an active Bash output tail after switching away and back", async () => {
    await createRoot(async (dispose) => {
      const fake = fakeRuntimeClient()
      const cache = createOutputTranscriptCache({ appService: fake.client, now: () => 1000, maxSessions: 2 })
      const bash: FrontendOutputBlock = { kind: "tool", id: "bash-active", name: "bash", action: "shell_exec", presentation: { name: "Bash", detail: "long command" }, status: "pending", timestamp: 1 }
      const streamingToolText = { [bash.id]: { content: "prior output\nstill running" } }
      await fake.live(cache, "s1", liveView([bash], streamingToolText))
      const s1 = cache.retain("s1")

      await seedComplete(cache, fake, "s2")
      s1.release()
      const s2 = cache.retain("s2")
      await seedComplete(cache, fake, "s3")
      expect(cache.view("s1")).toBeUndefined()

      const reopened = cache.retain("s1")
      const reopening = cache.open("s1")
      fake.settleTotal(fake.totalCalls().length - 1, 1)
      await Promise.resolve()
      fake.settleRange(fake.rangeCalls().length - 1, { ...rangeOk([bash]), streamingToolText })
      await reopening

      expect(outputView(cache, "s1").streamingToolText).toEqual(streamingToolText)
      s2.release()
      reopened.release()
      dispose()
    })
  })
})
