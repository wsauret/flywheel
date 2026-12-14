import assert from "node:assert/strict"
import { describe, test } from "node:test"
import type { FrontendOutputBlock } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { rendered } from "../blocks-render-loader-fixture.js"
import { mountToolGroup } from "../../render-ownership-loader-fixture.js"
import { reviewNoticeId } from "../../../../../../src/protocol/transcript/review-notice.js"
import { mutationEvidenceFixture } from "../../../../../../tests/fixtures/mutation-evidence-fixture.js"

const { renderGroup, tool } = rendered
const textOf = (html: string) => html.replace(/<!--[\s\S]*?-->|<[^>]*>/g, "")

describe("tool groups", () => {
  test("narration growth retains focused read links while repeated paths keep separate call identities", async () => {
    const reads = ["one", "two"].map(id => tool({ id, name: "read", action: "file_read", presentation: { name: "Read", detail: "src/file.ts" }, linkUri: "file:///repo/src/file.ts", status: "pending", fileChangeKind: undefined }))
    const mounted = mountToolGroup(reads, undefined, false, true)
    try {
      const links = mounted.fileLinks()
      assert.equal(links.length, 2)
      assert.notEqual(links[0], links[1])
      links[0]?.focus()
      mounted.publish({ blocks: [...structuredClone(reads), { kind: "text", id: "narration", content: "Still reading", timestamp: 2 }] })
      assert.equal(mounted.fileLinks()[0], links[0])
      assert.equal(mounted.fileLinks()[1], links[1])
      const click = links[0]?.properties.onClick
      if (typeof click === "function") click()
      assert.deepEqual(mounted.openedFiles(), ["/repo/src/file.ts"])
    } finally { mounted.dispose() }
  })
  const bash = (id: string, status: "pending" | "completed" | "error" = "completed") =>
    tool(status === "error"
      ? { id, name: "bash", action: "shell_exec", presentation: { name: "Bash", detail: `${id} --flag` }, status: "completed", fileChangeKind: undefined }
      : { id, name: "bash", action: "shell_exec", presentation: { name: "Bash", detail: `${id} --flag` }, status, fileChangeKind: undefined })

  test("Handoff keeps its own row and shows the wrapping summary outside the closed group", () => {
    const before = bash("check")
    const handoff = tool({ id: "report", name: "handoff", action: "handoff_write", status: "streaming", fileChangeKind: undefined,
      presentation: { name: "Handoff", detail: "" }, content: undefined })
    const mounted = mountToolGroup([before, handoff])
    try {
      const header = mounted.elements().find(node => node.properties.class === "tool-title")?.closest(".disclosure")
      assert.ok(header)
      const summary = "The results in checks/result.txt show that three checks passed."
      mounted.publish({ blocks: [before, { ...handoff, status: "completed", presentation: { name: "Handoff", detail: summary }, content: JSON.stringify({ summary }) }] })
      assert.equal(mounted.groupOpen(), false)
      assert.equal(mounted.details()[0]?.closest(".disclosure"), header)
      assert.equal(header.properties["aria-expanded"], false)
      assert.ok(mounted.text().includes(`Handoff${summary}`))
      assert.partialDeepStrictEqual(header.closest(".tool")?.properties.classList, { handoff: true })
    } finally { mounted.dispose() }
  })

  test("received messages count inside one command group and disclose in their original order", () => {
    const incoming = { kind: "userMessage" as const, id: "received", content: "Use main.ts", timestamp: 2, pending: false, injected: false,
      from: { sessionId: "sender", name: "Sender", relation: "sibling" as const, personWords: "Keep tests green" } }
    const children = [bash("before"), incoming, { ...incoming, id: "second", content: "Then check types", timestamp: 3 }, bash("after")]
    const closed = renderGroup(children)
    assert.match(closed, />Ran 2 commands, used 2 tools</)
    assert.doesNotMatch(closed, /Use main.ts/)
    const open = renderGroup(children, { reopened: true })
    assert.ok(open.indexOf("before --flag") < open.indexOf("Use main.ts"), open)
    assert.ok(open.indexOf("Use main.ts") < open.indexOf("Then check types"), open)
    assert.ok(open.indexOf("Then check types") < open.indexOf("after --flag"), open)
    assert.match(open, /Keep tests green/)
    const collapsedMessages = renderGroup(children, { reopened: true, collapsed: true })
    assert.match(collapsedMessages, /Message from/)
    assert.doesNotMatch(collapsedMessages, /Use main.ts/)
    const preview = renderGroup(children, { tailCanGrow: true, collapsed: true })
    assert.match(preview, /Message from/)
    assert.doesNotMatch(preview, /Use main.ts/)
    const alone = renderGroup([incoming], { collapsed: true })
    assert.match(alone, />Used 1 tool</)
    assert.doesNotMatch(alone, /Message from/)
    assert.match(renderGroup([incoming], { reopened: true, collapsed: true }), /Message from/)
  })

  test("a skill update counts once in its group and discloses the recorded diff", async () => {
    const fixture = await mutationEvidenceFixture({ version: 1, files: [
      { path: ".flywheel/skills/provider-quirks/SKILL.md", change: "modified", unifiedDiff: "@@ -1 +1 @@\n-old quirk\n+new quirk" },
    ], omissions: [] })
    try {
      const id = "saved-review"
      await fixture.reader.open(id, fixture.evidence.manifest, { previews: true }).loadFiles()
      const notice = { kind: "system" as const, id, message: "Updated skill: `provider-quirks`.", mutationEvidence: fixture.evidence, timestamp: 2 }
      const unrelated = mountToolGroup([{ ...notice, message: "Updated skill: `other`." }])
      try {
        assert.equal(unrelated.wrapper(), undefined)
        assert.ok(unrelated.text().includes("Updated skill: `other`."))
      } finally { unrelated.dispose() }
      const children = [bash("before"), notice, bash("after")]
      const singleton = renderGroup([{ ...bash("one"), exitCode: 3 }, notice], { reopened: true, collapsed: true })
      assert.match(textOf(singleton), /Ran a command, used 1 tool \(1 failed\)/)
      assert.match(textOf(singleton), /Bashone --flag.*exit 3.*Update Skill/)
      const script = tool({ id: "script", name: "code", status: "completed", fileChangeKind: undefined })
      const noChange = { kind: "system" as const, id: reviewNoticeId("empty"), message: "The learning review found nothing to save from this chat.", timestamp: 2 }
      const standalone = mountToolGroup([script, noChange])
      try {
        assert.equal(standalone.wrapper(), undefined)
        assert.ok(standalone.text().includes(noChange.message))
        assert.doesNotMatch(standalone.text(), /Interrupted/)
      } finally { standalone.dispose() }
      const interrupted = renderGroup([{ ...script, status: "interrupted" }, bash("one"), notice], { collapsed: true })
      assert.match(textOf(interrupted), /Ran a command.*Interrupted/)
      assert.doesNotMatch(interrupted, /Bashone|Update Skill/)
      const closed = renderGroup(children)
      assert.match(closed, />Ran 2 commands, used 1 tool</)
      assert.doesNotMatch(closed, /Update Skill/)
      const rowClosed = renderGroup(children, { reopened: true, collapsed: true, mutationEvidence: fixture.reader })
      assert.match(rowClosed, /aria-expanded="false"[^>]*><span class="chevron">▸<\/span><span class="tool-title">Update Skill<\/span><span class="tool-detail">provider-quirks</)
      assert.doesNotMatch(rowClosed, /block system|class="file-diff"/)
      const open = renderGroup(children, { reopened: true, mutationEvidence: fixture.reader })
      assert.ok(open.indexOf("before --flag") < open.indexOf("Update Skill"), open)
      assert.ok(open.indexOf("Update Skill") < open.indexOf("after --flag"), open)
      const row = open.slice(open.indexOf("Update Skill"), open.indexOf("after --flag"))
      assert.match(row, /class="file-diff"/)
      assert.match(row, /SKILL\.md/)
    } finally { fixture.reader.dispose() }
  })

  test("a live skill group keeps its open write or diff as another call joins", async () => {
    for (const change of ["added", "modified"] as const) {
      const added = change === "added"
      const fixture = await mutationEvidenceFixture({ version: 1, files: [
        { path: ".flywheel/skills/example/SKILL.md", change, unifiedDiff: added ? "@@ -0,0 +1 @@\n+New guidance" : "@@ -1 +1 @@\n-Old guidance\n+New guidance" },
      ], omissions: [] })
      const id = reviewNoticeId(change)
      const notice = { kind: "system" as const, id, message: `${added ? "Created" : "Updated"} skill: \`example\`.`, mutationEvidence: fixture.evidence, timestamp: 2 }
      await fixture.reader.open(id, fixture.evidence.manifest, { previews: true }).loadFiles()
      const mounted = mountToolGroup([notice], undefined, false, false, fixture.reader)
      try {
        assert.match(mounted.text(), /Used 1 tool.*(Create|Update) Skillexample/)
        const detail = mounted.details()[0]
        const click = detail?.closest(".disclosure")?.properties.onClick
        assert.equal(typeof click, "function")
        if (typeof click === "function") click()
        const html = () => mounted.elements().map(node => node.properties.innerHTML ?? "").join("")
        assert.match(html(), /New guidance/)
        if (added) assert.doesNotMatch(html(), /diff-marker|diff-add/)
        else assert.match(html(), /diff-del.*Old guidance.*diff-add.*New guidance/)
        mounted.publish({ blocks: [notice, bash("after")] })
        assert.equal(mounted.details()[0], detail)
        assert.match(mounted.text(), /Ran a command, used 1 tool/)
        assert.match(html(), /New guidance/)
      } finally { mounted.dispose(); fixture.reader.dispose() }
    }
  })

  test("a watch notice renders as an uncounted watch row of its group, in its place", () => {
    const notice = { kind: "system" as const, id: "watch:bash-bg-1:42", message: "ERROR one", timestamp: 2,
      watch: { processId: "bash-bg-1", description: "tail -f app.log", summary: "Follow the app log", kind: "event" as const } }
    const children = [bash("before"), notice, bash("after")]
    const singleton = renderGroup([notice, bash("one")], { reopened: true, collapsed: true })
    assert.match(singleton, />Ran a command</)
    assert.match(textOf(singleton), /Follow the app log.*Bashone --flag/)
    const closed = renderGroup(children)
    assert.match(closed, />Ran 2 commands</)
    assert.doesNotMatch(closed, /Follow the app log/)
    const open = renderGroup(children, { reopened: true })
    assert.ok(open.indexOf("before --flag") < open.indexOf("Follow the app log"), open)
    assert.ok(open.indexOf("Follow the app log") < open.indexOf("after --flag"), open)
    assert.match(open.slice(open.indexOf("before --flag"), open.indexOf("after --flag")), /class="disclosure watch-head"/)
    const alone = renderGroup([notice], { collapsed: true })
    assert.match(alone, />1 watch update</)
    assert.doesNotMatch(alone, /used 1 tool|data-watch-tool/i)
    assert.match(renderGroup([notice], { reopened: true, openWatch: true }), /ERROR one/)
  })

  test("one command stays under its heading until opened", () => {
    const closed = renderGroup([bash("bun-test")])
    assert.match(closed, />Ran a command</)
    assert.doesNotMatch(closed, /bun-test --flag/)
    const html = renderGroup([bash("bun-test")], { reopened: true })
    assert.match(html, /tool-group-head/)
    assert.match(html, /class="tool-title">Bash</)
    assert.match(html, /bun-test --flag/)
  })

  test("a stretch of one read names its file by basename, as its compact row would", () => {
    const html = renderGroup([tool({ id: "read-1", name: "read", action: "file_read", presentation: { name: "Read", detail: "src/orchestration/agent-runtime/agent.ts" }, linkUri: "file:///repo/src/orchestration/agent-runtime/agent.ts", status: "completed", fileChangeKind: undefined })], { reopened: true })
    assert.match(html, />Used 1 tool</)
    assert.match(html, /class="tool-title">Read</)
    assert.match(html, /class="tool-detail">agent\.ts</)
    assert.doesNotMatch(html, /agent-runtime\/agent/)
  })

  test("two or more calls collapse under a counting header", () => {
    const html = renderGroup([bash("one"), bash("two"), tool({ id: "r", name: "read", action: "file_read", presentation: { name: "Read", detail: "a.ts" }, status: "completed", fileChangeKind: undefined })])
    assert.match(html, /tool-group-head/)
    assert.match(html, />Ran 2 commands, used 1 tool</)
    assert.match(html, /aria-expanded="false"/)
    assert.doesNotMatch(html, /one --flag/)
    assert.match(html, /<svg[^>]*class="icon"/)
    assert.equal((html.match(/<svg/g) ?? []).length, 1)
    assert.match(html, /d="M3 4l4 4-4 4M9 12h4"/)
    const read = tool({ id: "r", name: "read", action: "file_read", fileChangeKind: undefined })
    assert.match(renderGroup([bash("one"), read]), /d="M3 4l4 4-4 4M9 12h4"/)
    assert.match(renderGroup([bash("one"), read, { ...read, id: "r2" }]), /d="M3 4.5h10M3 8h10M3 11.5h10"/)
  })

  test("the complete outcome tally stays separate from the heading even during live work", () => {
    const html = renderGroup([{ ...bash("one"), status: "error", errorMessage: "Failed" }, bash("two")])
    assert.match(html, /class="tool-group-outcome">\(1 failed\)<\/span>/)
    const live = renderGroup([{ ...bash("one"), exitCode: 1 }, { ...bash("two"), status: "interrupted" }, bash("three", "pending")])
    assert.match(live, /class="tool-group-outcome">\(1 failed, 1 interrupted\)<\/span>/)
    assert.equal(textOf(html.slice(html.indexOf("<button"), html.indexOf("</button>"))), "▸Ran 2 commands (1 failed)")
  })

  const boundary = { kind: "text", id: "boundary", timestamp: 2000, content: "Next step" } as const
  const groupBoundaries = {
    message: boundary,
    "provisional Ask User": { kind: "tool", id: "q", name: "ask_user", action: "ask_user", status: "streaming", timestamp: 2000, presentation: { name: "Ask User", detail: "Which?" } },
    "pending question": { kind: "question", toolUseId: "q", timestamp: 2000, questions: [{ question: "Which?", choices: [{ kind: "option", label: "Main" }], multiSelect: false }] },
    edit: { kind: "tool", id: "edit", name: "edit", action: "file_edit", status: "completed", timestamp: 2000, presentation: { name: "Edit", detail: "a.ts" } },
    write: { kind: "tool", id: "write", name: "write", action: "file_write", status: "completed", timestamp: 2000, presentation: { name: "Write", detail: "b.ts" } },
    subagent: { kind: "agentGroup", containerKind: "subagent", id: "agent", toolUseId: "spawn", label: "Explorer", description: "Inspect files", status: "active", children: [], totalToolCount: 0, timestamp: 2000 },
  } satisfies { [name: string]: FrontendOutputBlock }

  for (const [name, next] of Object.entries(groupBoundaries)) {
    test(`an untouched preview closes after the last command finishes at this boundary: ${name}`, () => {
      const calls = ["a", "b", "c", "d", "e"].map(id => bash(id))
      const mounted = mountToolGroup(calls.slice(0, 4))
      try {
        assert.doesNotMatch(mounted.text(), /Show all|Show preview/)
        mounted.publish({ blocks: calls, activity: "thinking" })
        assert.equal(mounted.details().length, 4)
        assert.match(mounted.text(), /Show all/)
        mounted.publish({ blocks: [...calls, next] })
        assert.equal(mounted.groupOpen(), false)
        assert.equal(mounted.preview(), undefined)
        assert.doesNotMatch(mounted.text(), /Show all|Show preview/)
        mounted.toggle()
        assert.equal(mounted.details().filter(node => node.closest(".group-body")).length, calls.length)
        assert.equal(mounted.preview(), undefined)
        assert.doesNotMatch(mounted.text(), /Show all|Show preview/)
      } finally { mounted.dispose() }
    })
  }

  for (const mode of ["preview", "all", "output"]) test(`the group settles with ${mode} showing`, () => {
    const calls = ["a", "b", "c", "d", "e"].map(id => ({ ...bash(id), content: "command output" }))
    const mounted = mountToolGroup(calls)
    try {
      const header = mounted.header()
      if (mode === "output") {
        const click = mounted.details()[0]?.closest(".disclosure")?.properties.onClick
        assert.ok(typeof click === "function")
        click()
      }
      const toggleLength = mounted.elements().find(node => node.textContent === "Show all" && node.tag === "button")?.properties.onClick
      assert.ok(typeof toggleLength === "function")
      toggleLength()
      if (mode !== "all") toggleLength()
      assert.equal(mounted.details().length, mode === "all" ? 5 : 4)
      if (mode === "preview") {
        const saved = mounted.reading()
        assert.deepEqual([...(saved?.open ?? []), ...(saved?.closed ?? [])], [])
      }
      mounted.publish({ blocks: [...calls, boundary] })
      assert.equal(mounted.header(), header)
      assert.equal(mounted.details().length, mode === "preview" ? 0 : 5)
      if (mode === "output") assert.equal(mounted.details()[1]?.closest(".disclosure")?.properties["aria-expanded"], true)
    } finally { mounted.dispose() }
  })

  test("a background command outside the preview delays automatic closure until it stops", () => {
    const launch = { ...bash("build"), background: true }
    const rest = ["a", "b", "c", "d", "e"].map(id => bash(id))
    const running = { activeForegroundBashToolCallIds: [], processorHeldToolCallIds: [], activeBackgroundCommands: [{ id: "process", toolUseId: launch.id, description: "Build", startedAtMs: 0 }] }
    const mounted = mountToolGroup([launch])
    try {
      mounted.publish({ processStatus: running, blocks: [launch, ...rest] })
      const button = mounted.elements().find(node => node.tag === "button" && node.textContent === "Show all")
      assert.ok(button)
      mounted.publish({ blocks: [launch, ...rest, boundary] })
      assert.ok(mounted.elements().includes(button))
      mounted.publish({ blocks: [{ ...launch, endedAt: 3000 }, ...rest, boundary] })
      assert.ok(mounted.elements().includes(button))
      mounted.publish({ processStatus: { ...running, activeBackgroundCommands: [] } })
      assert.equal(mounted.groupOpen(), false)
      mounted.toggle()
      assert.equal(mounted.details().length, 6)
      assert.doesNotMatch(mounted.text(), /Show all|Show preview/)
    } finally { mounted.dispose() }
  })

  test("a group with a running member pulses its marker", () => {
    const html = renderGroup([bash("one"), bash("two", "pending")])
    assert.match(html, /marker-dot live/)
    const children = [bash("one"), { ...bash("two"), background: true }]
    const active = renderGroup(children, {
      processStatus: { activeBackgroundCommands: [{ id: "process-2", toolUseId: "two", description: "Shell", startedAtMs: 0 }], activeForegroundBashToolCallIds: [] },
    })
    assert.match(active, /marker-dot live/)
    assert.match(active, /tool-group-head[^>]*aria-expanded="true"/)
    assert.match(active, /two --flag/)
    assert.doesNotMatch(renderGroup(children), /marker-dot live/)
  })
})

test("running stretches preview exactly their newest four calls, then hide all children once settled", () => {
  const calls = Array.from({ length: 6 }, (_, i) => tool({
    id: `preview-${i}`, name: "bash", action: "shell_exec", fileChangeKind: undefined,
    presentation: { name: "Bash", detail: `unique-call-${i}` }, timestamp: 1000 + i * 1000,
    status: i === 5 ? "pending" : "completed",
  }))
  const live = renderGroup(calls, { now: 8000 })
  assert.match(live, /tool-group-head[^>]*aria-expanded="true"/)
  assert.match(live, /unique-call-5.*Show all/)
  assert.doesNotMatch(live, /unique-call-[01]/)
  for (let i = 2; i < 6; i++) assert.ok(live.includes(`unique-call-${i}`))
  assert.match(textOf(live), / · 7s/)
  assert.equal((live.match(/<time/g) ?? []).length, 1)
  const settledCalls = calls.map(call => ({ ...call, status: "completed" as const }))
  const gap = renderGroup(settledCalls, { tailCanGrow: true, now: 8000 })
  assert.doesNotMatch(gap, /unique-call-[01]|marker-dot live| · 7s/)
  for (let i = 2; i < 6; i++) assert.ok(gap.includes(`unique-call-${i}`))
  const settled = renderGroup(settledCalls, { end: 9000 })
  assert.doesNotMatch(settled, /Show all|Show preview/)
  assert.doesNotMatch(settled, /unique-call-/)
  assert.equal((settled.match(/<time/g) ?? []).length, 1)
  const open = renderGroup(settledCalls, { end: 9000, reopened: true })
  assert.match(open, /unique-call-5/)
  assert.doesNotMatch(open, /group-length|live-preview/)
  assert.ok(open.includes("unique-call-0"))
  assert.equal((open.match(/<time/g) ?? []).length, 7)
  const empty = renderGroup([tool({ name: "code", status: "interrupted", fileChangeKind: undefined })], { end: 5000 })
  assert.match(textOf(empty), / · 5s/)
  assert.match(textOf(empty), /interrupted/i)
})

test("reads merge before the four-row preview, but the heading counts every call", () => {
  const batch = ["a", "b", "c", "d"].map(id => tool({
    id, name: "list", action: "list", presentation: { name: "List", detail: `folder-${id}` }, fileChangeKind: undefined, status: "completed",
  }))
  const reads = ["x.ts", "y.ts", "z.ts"].map(id => tool({
    id, name: "read", action: "file_read", presentation: { name: "Read", detail: id }, fileChangeKind: undefined,
  }))
  const preview = textOf(renderGroup([...batch, ...reads]))
  assert.match(preview, /Used 7 tools.*folder-b.*folder-c.*folder-d.*Readx\.ts, y\.ts, z\.ts/)
  assert.doesNotMatch(preview, /folder-a/)
  const four = [...batch.slice(0, 3), ...reads]
  const mounted = mountToolGroup(four)
  try {
    const action = mounted.elements().find(node => node.properties["aria-label"] === "Show individual reads")
    assert.ok(action)
    assert.doesNotMatch(mounted.text(), /Show all|Show preview/)
    mounted.publish({ blocks: [...four, batch[3]!] })
    assert.ok(mounted.elements().includes(action))
    assert.match(mounted.text(), /folder-d.*Show all/)
  } finally { mounted.dispose() }
  assert.doesNotMatch(renderGroup(four, { reopened: true }), /Show all|Show preview/)
})

test("a linked watch keeps its command, output and outcome together, including a watched edit", () => {
  const entry = tool({
    id: "follow", name: "bash", action: "shell_exec", status: "completed", fileChangeKind: undefined,
    presentation: { name: "Bash", detail: "tail -f app.log", summary: "Follow the app log" },
    content: "first\nsecond", watchCommand: { processId: "p", lineCount: 2, dropped: 1, outcome: "Stopped" },
  })
  const closed = renderGroup([entry], { reopened: true, collapsed: true })
  assert.match(textOf(closed), /WatchFollow the app log.*2 lines.*1 dropped.*Stopped/)
  assert.doesNotMatch(closed, /first|tail -f/)
  const open = renderGroup([entry], { reopened: true })
  assert.match(textOf(open), /tail -f app.log.*first\nsecond/)
  const edit = rendered.renderBlock({ ...entry, declaresMutation: true })
  assert.match(textOf(edit), /WatchFollow the app log.*2 lines.*Stopped.*first\nsecond/)
  const fallback = renderGroup([{ ...entry, presentation: { name: "Bash", detail: "tail -f app.log" } }], { reopened: true })
  assert.match(textOf(fallback), /Watchtail -f app.log.*2 lines/)
  const tail = renderGroup([{ ...entry, content: "second\n" }], { reopened: true })
  assert.match(textOf(tail), /1 line omittedsecond\n/)
})
