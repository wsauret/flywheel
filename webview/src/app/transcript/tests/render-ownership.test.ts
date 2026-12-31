import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { jest, spyOn } from "bun:test"
import { mutationEvidenceFixture } from "../../../../../tests/fixtures/mutation-evidence-fixture.js"
import hljs from "highlight.js/lib/common"

import type { FrontendOutputBlock, FrontendToolEntry } from "../../../../../src/protocol/runtime/app-service-types.js"
import * as markdown from "../blocks/text/markdown.js"

import { mountTimedRows, mountUserMessage, mountTool, mountToolGroup, mountAgentGroup } from "../render-ownership-loader-fixture.js"

function tool(content: string): FrontendToolEntry {
  return {
    kind: "tool", id: "ownership-tool", name: "example", action: "shell_exec",
    presentation: { name: "Example", detail: "" },
    timestamp: 0, status: "completed", content, filetype: "ts",
  }
}

describe("mounted render ownership", () => {
  test("a watched edit loads and retries omitted output alongside its landed files", async () => {
    const fixture = await mutationEvidenceFixture({ version: 1, files: [
      { path: "app.ts", change: "modified", unifiedDiff: "@@ -1 +1 @@\n+changed" },
    ], omissions: [] })
    const command: FrontendToolEntry = {
      kind: "tool", id: "follow", name: "bash", action: "shell_exec", status: "completed", timestamp: 0,
      presentation: { name: "Bash", detail: "follow" }, watchCommand: { processId: "p", lineCount: 2 },
      declaresMutation: true, mutationEvidence: fixture.evidence, contentOmittedLines: 2,
    }
    jest.useFakeTimers()
    const mounted = mountToolGroup([command], undefined, false, false, fixture.reader)
    try {
      mounted.markBlock("tool:follow")
      assert.deepEqual(mounted.hydrationRequests, ["follow"])
      const output = mounted.elements().find(node => node.properties.class === "watch-text")
      assert.ok(output)
      jest.advanceTimersByTime(4000)
      const retry = mounted.elements().find(node => node.properties.class === "hydrate")?.properties.onClick
      assert.ok(typeof retry === "function")
      retry()
      assert.deepEqual(mounted.hydrationRequests, ["follow", "follow"])
      mounted.publish({ bodies: { follow: { blockId: "tool:follow", content: "live tail", newer: { kind: "failed", cause: new Error("output unavailable") } } } })
      jest.advanceTimersByTime(4000)
      assert.match(mounted.text(), /live tail.*Not updated: output unavailable.*Retry/)
      assert.doesNotMatch(mounted.text(), /Load the rest/)
      mounted.elements().find(node => node.tag === "button" && node.properties.class === "ghost-text")?.click()
      assert.deepEqual(mounted.hydrationRequests, ["follow", "follow", "follow"])
      mounted.publish({ bodies: { follow: { blockId: "tool:follow", content: "first\nsecond", mutationEvidence: fixture.evidence } } })
      assert.match(mounted.text(), /first\nsecond/)
      assert.ok(mounted.elements().includes(output))
      assert.doesNotMatch(mounted.text(), /Load the rest/)
    } finally { mounted.dispose(); jest.useRealTimers(); fixture.reader.dispose() }
  })

  test("a linked Find delivery survives a command-only window and a later tail hydration", () => {
    const command: FrontendToolEntry = {
      kind: "tool", id: "follow", name: "bash", action: "shell_exec", status: "completed", timestamp: 0,
      presentation: { name: "Bash", detail: "follow" }, watchCommand: { processId: "p", lineCount: 1003 }, contentOmittedLines: 2,
    }
    const mounted = mountToolGroup([command, { kind: "text", id: "end", content: "Done", timestamp: 1 }])
    try {
      const memory = mounted.memory()
      assert.ok(memory)
      const watch = { processId: "p", description: "follow", toolUseId: "follow", kind: "event" as const }
      memory.watchHit = { kind: "system", id: "early", timestamp: 2, message: "earlyunique", watch: { ...watch, lineCount: 1 } }
      mounted.markBlock("tool:follow")
      assert.match(mounted.text(), /earlyunique/)
      const output = mounted.elements().find(node => node.properties.class === "watch-text")
      assert.ok(output)
      mounted.publish({ bodies: { follow: { blockId: "tool:follow", content: "late\nlast" } } })
      assert.match(mounted.text(), /earlyunique[\s\S]*1000 lines omitted[\s\S]*late\nlast/)
      memory.watchHit = { kind: "system", id: "late", timestamp: 3, message: "middle\nlate", watch: { ...watch, lineCount: 1002 } }
      mounted.markBlock("tool:follow")
      assert.doesNotMatch(mounted.text(), /earlyunique/)
      assert.match(mounted.text(), /middle\nlate\nlast/)
      assert.equal(mounted.text().match(/late/g)?.length, 1)
      assert.ok(mounted.elements().includes(output))
    } finally { mounted.dispose() }
  })

  test("a recalled message leaves the queued rows while the runtime's transcript still holds it (PI-INTERACTION-227)", () => {
    const queued = (id: string): FrontendOutputBlock => ({ kind: "userMessage", id: `row-${id}`, content: `queued ${id}`, timestamp: 1, pending: true, injected: false, submissionIds: [id] })
    const mounted = mountToolGroup([queued("first"), queued("second")])
    try {
      const first = mounted.rows()[0]?.node
      assert.match(mounted.text(), /queued first[\s\S]*queued second/)
      mounted.publish({ recalledSubmissions: new Set(["second"]) })
      assert.doesNotMatch(mounted.text(), /queued second/)
      assert.deepEqual(mounted.rows().map(row => row.node), [first])
    } finally { mounted.dispose() }
  })

  test("a script moving to the background keeps its command mounted with its own Stop", () => {
    const script: FrontendToolEntry = { kind: "tool", id: "script", name: "code", action: "shell_exec", timestamp: 1, status: "pending", presentation: { name: "Code", detail: "const rows = await load()" } }
    const call = (id: string, timestamp: number): FrontendToolEntry => ({ kind: "tool", id, name: "bash", action: "shell_exec", timestamp, status: "completed", presentation: { name: "Bash", detail: id }, runCategoryOverride: "execute" })
    const managed = { activeForegroundBashToolCallIds: [], processorHeldToolCallIds: [], activeBackgroundCommands: [{ id: "bash-bg-1", toolUseId: "script#1", description: "Build", startedAtMs: 1 }] }
    const reply: FrontendOutputBlock = { kind: "text", id: "reply", content: "The script runs.", timestamp: 4 }
    const mounted = mountToolGroup([script, call("script#1", 2)])
    const group = () => mounted.rows().find(row => row.id === "toolGroup:tool:script")?.node
    const line = (label: string) => mounted.elements().filter(node => node.textContent.includes(label)).at(-1)
    try {
      const before = group()
      const nested = line("script#1")
      assert.ok(before && nested)
      assert.doesNotMatch(mounted.text(), /const rows/)
      const moved: FrontendToolEntry = { ...script, status: "completed", background: true }
      const command = { ...call("script#1", 2), background: true }
      mounted.publish({ blocks: [moved, command, reply], processStatus: managed })
      assert.equal(group(), before)
      assert.ok(mounted.elements().includes(nested))
      assert.doesNotMatch(mounted.text(), /const rows/)
      const stop = mounted.elements().find(node => node.tag === "button" && node.textContent === "Stop")
      assert.ok(stop)
      // A later call of the script lands between rows that stay.
      const answer = line("The script runs.")
      mounted.publish({ blocks: [moved, command, call("script#2", 5), reply] })
      assert.ok([before, nested, stop, answer].every(node => node !== undefined && mounted.elements().includes(node)))
      assert.match(mounted.text(), /script#2/)
      stop.click()
      assert.deepEqual(mounted.terminated(), ["script#1"])
      mounted.publish({ blocks: [{ ...moved, endedAt: 6 }, command, call("script#2", 5), reply] })
      assert.doesNotMatch(mounted.text(), /const rows/)
      assert.ok(mounted.elements().includes(stop))
    } finally { mounted.dispose() }
  })

  test("token-only publications do not reread settled time labels", () => {
    const blocks: FrontendOutputBlock[] = Array.from({ length: 100 }, (_, i) => ({ kind: "text", id: `timed-${i}`, timestamp: i * 1000, content: "Settled" }))
    const mounted = mountTimedRows(blocks)
    try {
      const before = mounted.reads()
      for (let i = 0; i < 8; i++) mounted.publish(blocks.map(block => block.kind === "text" ? { ...block, content: `token-${i}` } : block))
      assert.equal(mounted.reads(), before)
      mounted.publish([...blocks, { kind: "text", id: "new-tail", timestamp: 101000, content: "Next" }])
      assert.equal(mounted.reads(), before + 1)
      assert.match(mounted.text(), / · 2s/)
    } finally { mounted.dispose() }
  })
  test("sent image rows hydrate once and keep markers while ordered previews arrive", () => {
    const block: Extract<FrontendOutputBlock, { kind: "userMessage" }> = {
      kind: "userMessage", id: "userMessage:images", timestamp: 0,
      content: "Review these\n[Image #1]\n[Image #2]", pending: false, injected: false, imageCount: 2,
    }
    const mounted = mountUserMessage(block)
    try {
      assert.deepEqual(mounted.hydrationRequests, [block.id])
      assert.match(mounted.text(), /Review these\n\[Image #1\]\n\[Image #2\]/)
      assert.equal(mounted.images().length, 0)
      mounted.setBlock({ ...block, timestamp: 1 })
      assert.deepEqual(mounted.hydrationRequests, [block.id])
      mounted.setBody({ blockId: block.id, images: [
        { mediaType: "image/png", data: "first" },
        { mediaType: "image/jpeg", data: "second" },
      ] })
      assert.deepEqual(mounted.images().map(image => image.properties.src), [
        "data:image/png;base64,first", "data:image/jpeg;base64,second",
      ])
      assert.match(mounted.text(), /\[Image #1\]\n\[Image #2\]/)
      mounted.dispose()
      mounted.setBlock({ ...block, id: "userMessage:disposed" })
      assert.deepEqual(mounted.hydrationRequests, [block.id])
    } finally { mounted.dispose() }
  })

  test("image-only rows reuse a hydrated body", () => {
    const block: Extract<FrontendOutputBlock, { kind: "userMessage" }> = {
      kind: "userMessage", id: "userMessage:saved", timestamp: 0,
      content: "[Image #1]", pending: false, injected: false, imageCount: 1,
    }
    const saved = mountUserMessage(block, {
      blockId: block.id, images: [{ mediaType: "image/png", data: "saved" }],
    })
    try {
      assert.deepEqual(saved.hydrationRequests, [])
      assert.equal(saved.images()[0]?.properties.src, "data:image/png;base64,saved")
      assert.match(saved.text(), /\[Image #1\]/)
    } finally { saved.dispose() }
  })

  test("a truncated agent group first renders its complete operation list from the top", () => {
    const operation = (id: string, detail: string): FrontendToolEntry => ({
      kind: "tool",
      id,
      name: "read", action: "file_read",
      presentation: { name: "Read", detail },
      timestamp: id === "first" ? 1000 : 9000,
      status: "completed",
    })
    const first = { ...operation("first", "first.ts"), action: "file_read" as const }
    const edit: FrontendToolEntry = { ...operation("edit", "middle.ts"), name: "edit", action: "file_edit", presentation: { name: "Edit", detail: "middle.ts" } }
    const tail = { ...operation("tail", "tail.ts"), action: "file_read" as const }
    const group: Extract<FrontendOutputBlock, { kind: "agentGroup" }> = {
      kind: "agentGroup", id: "agent-group",
      toolUseId: "subagent-call", containerKind: "subagent", label: "Explorer",
      description: "Inspect the transcript",
      status: "completed",
      children: [tail],
      totalToolCount: 3,
      timestamp: 0,
    }
    const mounted = mountAgentGroup(group)
    try {
      assert.equal(mounted.expansionPending(), true)
      mounted.open()
      assert.equal(mounted.hydrationRequests(), 1)
      assert.match(mounted.text(), /Reading…/)
      mounted.setRequest({ kind: "failed", message: "the read timed out" })
      assert.match(mounted.text(), /Could not read what this agent did: the read timed out/)
      assert.doesNotMatch(mounted.text(), /Reading…/)
      mounted.elements().find(node => node.tag === "button" && node.textContent === "Retry")?.click()
      assert.equal(mounted.hydrationRequests(), 2)
      mounted.setRequest({ kind: "loading" })
      // The reason and its pressed Retry stay until the read ends.
      assert.match(mounted.text(), /Could not read what this agent did: the read timed out/)
      assert.equal(mounted.elements().find(node => node.tag === "button" && node.textContent === "Retry")?.properties["aria-busy"], true)
      assert.doesNotMatch(mounted.text(), /tail\.ts/)

      mounted.setChildren({ children: [first, edit, tail], total: 3 })
      const text = mounted.text()
      assert.doesNotMatch(text, /Reading…|Could not read/)
      assert.match(text, /first\.ts/)
      assert.match(text, /tail\.ts/)
      assert.ok(text.indexOf("first.ts") < text.indexOf("middle.ts"))
      assert.ok(text.indexOf("middle.ts") < text.indexOf("tail.ts"))
      assert.match(text, / · 8s/)
    } finally { mounted.dispose() }
  })

  test("a complete agent group opens immediately without hydration", () => {
    const child: FrontendToolEntry = {
      kind: "tool", id: "only", name: "read", action: "file_read",
      presentation: { name: "Read", detail: "only.ts" },
      timestamp: 0, status: "completed",
    }
    const mounted = mountAgentGroup({
      kind: "agentGroup", id: "complete-agent-group",
      toolUseId: "complete-subagent-call", containerKind: "subagent", label: "Explorer",
      description: "Inspect one file",
      status: "completed", children: [child], totalToolCount: 1, timestamp: 0,
    })
    try {
      assert.equal(mounted.expansionPending(), false)
      mounted.open()
      assert.equal(mounted.hydrationRequests(), 0)
      assert.doesNotMatch(mounted.text(), /Reading…/)
      assert.match(mounted.text(), /only\.ts/)
    } finally { mounted.dispose() }
  })

  test("a subagent line keeps its row and cells as its newest call changes and the run settles", () => {
    const group: Extract<FrontendOutputBlock, { kind: "agentGroup" }> = {
      kind: "agentGroup", id: "agent-line", toolUseId: "agent-line", containerKind: "subagent",
      label: "Explorer", description: "Inspect files", model: "test high",
      status: "active", children: [], totalToolCount: 1, timestamp: 0, duration: 2000,
      linkUri: "flywheel://session/child", activity: { name: "Read", detail: "first.ts" },
    }
    const mounted = mountAgentGroup(group)
    const cell = (name: string) => mounted.elements().find(node => String(node.properties.class).split(" ").includes(name))
    try {
      const row = cell("subagent-line")
      const glyph = cell("workflow-card-glyph")
      const detail = cell("workflow-card-detail")
      const time = cell("row-duration")
      const elapsed = cell("row-elapsed")
      assert.ok(row)
      assert.ok(glyph)
      assert.ok(detail)
      assert.ok(time && elapsed)
      for (const update of [
        { ...group, activity: { name: "Tested", detail: "the renderer" } },
        { ...group, status: "completed" as const, summary: "Found the cause" },
      ]) {
        mounted.setBlock(update)
        assert.equal(cell("subagent-line"), row)
        assert.equal(cell("workflow-card-glyph"), glyph)
        assert.equal(cell("workflow-card-detail"), detail)
        assert.equal(cell("row-duration"), time)
        assert.equal(cell("row-elapsed"), elapsed)
        assert.equal(cell("workflow-card-time"), undefined)
        assert.ok(mounted.text().includes(update.status === "completed" ? "Found the cause" : "Tested the renderer"))
      }
      assert.match(mounted.text(), /✓Found the cause/)
      assert.doesNotMatch(mounted.text(), /first\.ts|Tested/)
    } finally { mounted.dispose() }
  })

  for (const kind of ["content", "invocation", "proposal"] as const) {
    test(`${kind} keeps only its current render until disclosure unmount`, () => {
      const entry = (source: string): FrontendToolEntry => {
        const base = tool(source)
        if (kind === "invocation") return { ...base, content: undefined, invocationBody: { content: source, filetype: "ts" } }
        if (kind === "proposal") return {
          ...base, status: "pending", content: undefined, fileChangeKind: "create",
          proposedDiff: { files: [{ id: "a.ts", path: "a.ts", action: "add",
            hunks: [{ id: "h", omittedBefore: 0, omittedAfter: 0,
              lines: [{ id: "line", kind: "add", text: source, partial: false }] }] }] },
        }
        return base
      }
      const render = spyOn(markdown, "renderCode")
      const highlight = spyOn(hljs, "highlight")
      const mounted = mountTool(entry("const first = 1"))
      try {
        assert.equal(render.mock.calls.length, 1)
        for (let revision = 0; revision < 8; revision++) {
          mounted.setEntry({ ...entry("const first = 1"), timestamp: revision + 1 })
        }
        assert.equal(render.mock.calls.length, 1, "unrelated row updates must not repeat rendering")
        mounted.setEntry(entry("const second = 2"))
        assert.equal(render.mock.calls.length, 2, "changed input must replace the current result")
        mounted.setEntry(entry("const first = 1"))
        assert.equal(render.mock.calls.length, 3)
        assert.equal(highlight.mock.calls.length, 3, "old prefixes must be recomputed, not globally retained")
        mounted.setOpen(false)
        mounted.setEntry(entry("const hidden = 3"))
        assert.equal(render.mock.calls.length, 3, "closed bodies must have no live rendering computation")
        mounted.setEntry(entry("const first = 1"))
        mounted.setOpen(true)
        assert.equal(render.mock.calls.length, 4)
        assert.equal(highlight.mock.calls.length, 4, "remount must not reuse a disposed result")
        mounted.dispose()
        mounted.setEntry(entry("const disposed = 4"))
        assert.equal(render.mock.calls.length, 4)
      } finally {
        mounted.dispose()
        render.mockRestore()
        highlight.mockRestore()
      }
    })
  }
})
