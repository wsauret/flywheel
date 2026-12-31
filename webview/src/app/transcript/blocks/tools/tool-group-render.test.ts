import assert from "node:assert/strict"
import { describe, test } from "node:test"
import type { FrontendOutputBlock } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { rendered } from "../blocks-render-loader-fixture.js"
import { mountToolGroup } from "../../render-ownership-loader-fixture.js"
import { reviewNoticeId } from "../../../../../../src/protocol/transcript/review-notice.js"
import { mutationEvidenceFixture } from "../../../../../../tests/fixtures/mutation-evidence-fixture.js"

const { renderGroup, tool } = rendered
const commands = ["inspect", "publish", "check", "format", "deploy", "clean"]
const textOf = (html: string) => html.replace(/<!--[\s\S]*?-->|<[^>]*>/g, "")

describe("tool groups", () => {
  test("narration growth retains focused read links while repeated paths keep separate call identities", async () => {
    const reads = ["one", "two"].map(id => tool({ id, name: "read", action: "file_read", presentation: { name: "Read", detail: "src/file.ts" }, linkUri: "file:///repo/src/file.ts", status: "pending", fileChangeKind: undefined, content: undefined }))
    const mounted = mountToolGroup(reads, undefined, false, true)
    try {
      const disclosure = mounted.elements().find(node => node.tag === "button" && node.textContent.includes("file.ts, file.ts"))
      const toggle = disclosure?.properties.onClick
      assert.ok(typeof toggle === "function")
      toggle()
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

  test("Handoff keeps its own row and shows the wrapping summary after a settled command", () => {
    const before = bash("check")
    const handoff = tool({ id: "report", name: "handoff", action: "handoff_write", status: "streaming", fileChangeKind: undefined,
      presentation: { name: "Handoff", detail: "" }, content: undefined })
    const mounted = mountToolGroup([before, handoff])
    try {
      const header = mounted.elements().find(node => node.properties.class === "tool-title" && node.textContent === "Handoff")?.closest(".disclosure")
      assert.ok(header)
      const summary = "The results in checks/result.txt show that three checks passed."
      mounted.publish({ blocks: [before, { ...handoff, status: "completed", presentation: { name: "Handoff", detail: summary }, content: JSON.stringify({ summary }) }] })
      assert.equal(mounted.groupOpen(), undefined)
      assert.equal(mounted.details().at(-1)?.closest(".disclosure"), header)
      assert.equal(header.properties["aria-expanded"], false)
      assert.ok(mounted.text().includes(`Handoff${summary}`))
      assert.partialDeepStrictEqual(header.closest(".tool")?.properties.classList, { handoff: true })
    } finally { mounted.dispose() }
  })

  // PI-INTERACTION-224
  test("a refused launch states its whole reason once, open or closed, beside ordinary failed rows", () => {
    const launch: FrontendOutputBlock = {
      kind: "agentGroup", containerKind: "subagent", id: "launch", toolUseId: "launch", label: "Explorer", description: "Find the loader", children: [], totalToolCount: 0, timestamp: 2,
      status: "error", failure: { title: "Subagent failed", message: "The launch was refused.", guidance: "Retry later.", detail: "Add a rationale." },
    }
    const failed = (id: string, name: string, action: "file_edit" | "file_write" | "handoff_write", detail: string, fileChangeKind?: "replace" | "create") =>
      ({ ...tool({ id, name, action, presentation: { name, detail }, fileChangeKind }), status: "error" as const, errorMessage: `${name} refused` })
    const children = [bash("before"), launch, failed("e", "Edit", "file_edit", "src/a.ts", "replace"), failed("w", "Write", "file_write", "src/b.ts", "create"), failed("h", "Handoff", "handoff_write", "Checks passed")]
    assert.match(textOf(renderGroup(children)), /Ran a command, used 4 tools \(4 failed\)/)
    for (const collapsed of [true, false]) {
      const open = renderGroup(children, { reopened: true, collapsed })
      const text = textOf(open)
      assert.match(text, /Subagent\[Explorer\] Find the loader.*The launch was refused\.\s+Add a rationale\./s)
      assert.equal(text.match(/The launch was refused/g)?.length, 1)
      assert.doesNotMatch(text, /Retry later/)
      assert.match(text, /Edita\.ts.*Edit refused.*Writeb\.ts.*Write refused.*HandoffChecks passed.*Handoff refused/s)
      assert.equal(open.match(/status-error/g)?.length, 4)
      assert.doesNotMatch(open, /agent-group-block/)
    }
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
    const live = renderGroup(children, { tailCanGrow: true, collapsed: true })
    assert.match(live, /Message from/)
    assert.doesNotMatch(live, /Use main.ts/)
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
      const skill = renderGroup([notice], { mutationEvidence: fixture.reader })
      assert.doesNotMatch(skill, /tool-group-head/)
      assert.match(skill, /Update Skill.*file-diff/s)
      const singleton = renderGroup([{ ...bash("one"), exitCode: 3 }, notice], { reopened: true, collapsed: true })
      assert.match(textOf(singleton), /Ran a command, used 1 tool \(1 failed\)/)
      assert.match(textOf(singleton), /Bashone --flag.*exit 3.*Update Skill/)
      const script = tool({ id: "script", name: "code", action: "shell_exec", status: "completed", fileChangeKind: undefined })
      const noChange = { kind: "system" as const, id: reviewNoticeId("empty"), message: "The learning review found nothing to save from this session.", timestamp: 2 }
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

  test("two or more calls collapse under a counting header", () => {
    const html = renderGroup([bash("one"), bash("two"), tool({ id: "r", name: "read", action: "file_read", presentation: { name: "Read", detail: "a.ts" }, status: "completed", fileChangeKind: undefined })])
    assert.match(html, /tool-group-head/)
    assert.match(html, />2 commands, 1 read</)
    assert.match(html, /aria-expanded="false"/)
    assert.doesNotMatch(html, /one --flag|<svg/)
  })

  test("a lone finished background command shows its own duration even at the tail", () => {
    const command = { ...bash("build"), background: true, timestamp: 1000, endedAt: 4000 }
    for (const end of [undefined, 9000]) {
      const html = renderGroup([command], end ? { end } : {})
      assert.match(textOf(html), / · 3s/)
      assert.equal(html.match(/<time/g)?.length, 1)
    }
  })

  // PI-INTERACTION-140
  for (const [endedAs, label] of [["stopped", "Stopped"], ["cancelled", "Canceled"]] as const) {
    test(`the row of a background command that was ${endedAs} reads ${label}`, () => {
      const html = renderGroup([{ ...bash("build"), background: true, timestamp: 1000, endedAt: 4000, endedAs }])
      assert.ok(textOf(html).includes(`build --flag${label}`))
    })
  }

  // PI-INTERACTION-156
  test("a memory call can open only when it holds the evidence of what it saved", async () => {
    const fixture = await mutationEvidenceFixture({ version: 1, files: [{ path: "memory/project.md", change: "modified", unifiedDiff: "@@ -1 +1 @@\n-Prefers npm\n+Prefers Bun" }], omissions: [] })
    try {
      const call = tool({ id: "memory", name: "memory", action: "ui_meta", presentation: { name: "Add Memory", detail: "Runtime" }, status: "completed", fileChangeKind: undefined, content: undefined })
      assert.match(renderGroup([call]), /disclosure static/)
      assert.doesNotMatch(renderGroup([{ ...call, mutationEvidence: fixture.evidence }]), /disclosure static/)
    } finally { fixture.reader.dispose() }
  })

  test("the complete outcome tally stays separate from the heading even during live work", () => {
    const html = renderGroup([{ ...bash("one"), status: "error", errorMessage: "Failed" }, bash("two")])
    assert.match(html, /class="tool-group-outcome">\(1 failed\)<\/span>/)
    const live = renderGroup([{ ...bash("one"), exitCode: 1 }, { ...bash("two"), status: "interrupted" }, bash("three", "pending")])
    assert.match(live, /marker-dot live/)
    assert.match(textOf(live), /3 commands \(1 failed\) \(1 interrupted\)/)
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
    test(`an untouched group closes after the last command finishes at this boundary: ${name}`, () => {
      const calls = commands.slice(0, 5).map(id => bash(id))
      const mounted = mountToolGroup(calls.slice(0, 4))
      try {
        const first = mounted.details()[0]
        mounted.publish({ blocks: calls, activity: "thinking" })
        assert.equal(mounted.details().length, calls.length)
        assert.equal(mounted.details()[0], first)
        mounted.publish({ blocks: [...calls, next] })
        assert.equal(mounted.groupOpen(), false)
        mounted.toggle()
        assert.equal(mounted.details().filter(node => node.closest(".group-body")).length, calls.length)
      } finally { mounted.dispose() }
    })
  }

  for (const choice of ["closed", "reopened"]) test(`the heading keeps the group ${choice} through settlement`, () => {
    const calls = [bash("inspect"), bash("publish")]
    const mounted = mountToolGroup(calls)
    try {
      const header = mounted.header()
      mounted.toggle()
      if (choice === "reopened") mounted.toggle()
      mounted.publish({ blocks: [...calls, boundary] })
      assert.equal(mounted.header(), header)
      assert.equal(mounted.details().length, choice === "closed" ? 0 : calls.length)
    } finally { mounted.dispose() }
  })

  test("a background command delays automatic closure until it stops", () => {
    const launch = { ...bash("build"), background: true }
    const rest = commands.slice(0, 5).map(id => bash(id))
    const running = { activeForegroundBashToolCallIds: [], processorHeldToolCallIds: [], activeBackgroundCommands: [{ id: "process", toolUseId: launch.id, description: "Build", startedAtMs: 0 }] }
    const mounted = mountToolGroup([launch])
    try {
      mounted.publish({ processStatus: running, blocks: [launch, ...rest] })
      const command = mounted.details()[0]
      assert.ok(command)
      mounted.publish({ blocks: [launch, ...rest, boundary] })
      assert.equal(mounted.details()[0], command)
      assert.equal(mounted.groupOpen(), true)
      assert.equal(mounted.liveMarkers(), 2, "the group and background command both pulse")
      assert.match(mounted.text(), /build --flag/)
      mounted.publish({ blocks: [{ ...launch, endedAt: 3000 }, ...rest, boundary] })
      assert.equal(mounted.details()[0], command)
      mounted.publish({ processStatus: { ...running, activeBackgroundCommands: [] } })
      assert.equal(mounted.groupOpen(), false)
      assert.equal(mounted.liveMarkers(), 0)
      mounted.toggle()
      assert.equal(mounted.details().length, 6)
      assert.equal(mounted.liveMarkers(), 0, "the reopened stopped command does not pulse")
      assert.doesNotMatch(mounted.text(), /Show all|Show preview/)
    } finally { mounted.dispose() }
  })

})

test("running stretches show every call, then hide all children once settled", () => {
  const calls = commands.map((command, i) => tool({
    id: `call-${i}`, name: "bash", action: "shell_exec", fileChangeKind: undefined,
    presentation: { name: "Bash", detail: `unique-call-${command}` }, timestamp: i === 0 ? 7000 : i * 1000,
    status: i === 5 ? "pending" : "completed",
  }))
  const live = renderGroup(calls, { now: 8000 })
  assert.match(live, /marker-dot live/)
  assert.match(live, /row-meta live-time/)
  assert.match(live, /tool-group-head[^>]*aria-expanded="true"/)
  assert.doesNotMatch(live, /Show all|Show preview/)
  for (let i = 0; i < calls.length; i++) assert.ok(live.includes(`unique-call-${commands[i]}`))
  assert.match(textOf(live), / · 7s/)
  assert.equal((live.match(/<time/g) ?? []).length, 7)
  const settledCalls = calls.map(call => ({ ...call, status: "completed" as const }))
  const gap = renderGroup(settledCalls, { tailCanGrow: true, now: 8000 })
  assert.doesNotMatch(gap, /marker-dot live| · 7s/)
  for (let i = 0; i < calls.length; i++) assert.ok(gap.includes(`unique-call-${commands[i]}`))
  const settled = renderGroup(settledCalls, { end: 9000 })
  assert.doesNotMatch(settled, /Show all|Show preview/)
  assert.doesNotMatch(settled, /unique-call-/)
  assert.equal((settled.match(/<time/g) ?? []).length, 1)
  const open = renderGroup(settledCalls, { end: 9000, reopened: true })
  assert.doesNotMatch(settled, /live-time/)
  assert.match(open, /row-meta live-time/)
  assert.match(textOf(open), / · 8s/)
  assert.doesNotMatch(renderGroup(settledCalls.slice(0, 1)), /live-time/)
  assert.match(open, /unique-call-clean/)
  assert.ok(open.includes("unique-call-inspect"))
  assert.equal((open.match(/<time/g) ?? []).length, 7)
  const empty = renderGroup([tool({ name: "code", action: "shell_exec", status: "interrupted", fileChangeKind: undefined })], { end: 5000 })
  assert.match(textOf(empty), / · 5s/)
  assert.match(textOf(empty), /interrupted/i)
})

test("live groups fold consecutive calls of one tool and count every call", () => {
  const batch = ["a", "b", "c", "d"].map(id => tool({
    id, name: "list", action: "list", presentation: { name: "List", detail: `folder-${id}` }, fileChangeKind: undefined, status: "completed",
  }))
  const reads = ["x.ts", "y.ts", "z.ts"].map(id => tool({
    id, name: "read", action: "file_read", presentation: { name: "Read", detail: id }, fileChangeKind: undefined,
  }))
  const live = renderGroup([...batch, ...reads])
  assert.match(textOf(live), /3 reads, 4 listings.*Listfolder-a×4.*Readx\.ts, y\.ts, z\.ts/)
  assert.equal(textOf(live).match(/Read/g)?.length, 1)
  assert.doesNotMatch(live, /Show individual reads|Show compact reads/)
})

test("checkpoint reads share a heading and identify interruptions, errors and blocked results", () => {
  const reads = ["", "Decisions", "References", "Next step"].map((detail, index) => tool({
    id: `section-${index}`, name: "checkpoint_read", action: "ui_meta", presentation: { name: "Read Checkpoint", detail },
    status: "completed", content: index ? undefined : "Overview result", fileChangeKind: undefined,
  }))
  const calls = [reads[0]!, { ...reads[1]!, status: "interrupted" as const },
    { ...reads[2]!, status: "error" as const, errorMessage: "Missing section" },
    { ...reads[3]!, status: "blocked" as const, statusMessage: "Please wait" }]
  const closed = textOf(renderGroup(calls, { tailCanGrow: true }))
  assert.match(closed, /Read CheckpointOverview, Decisions, References, Next step/)
  assert.doesNotMatch(closed, /Overview result/)
  const open = textOf(renderGroup(calls, { reopened: true }))
  assert.match(open, /OverviewOverview result.*Decisions.*Interrupted.*References.*Missing section.*Next step.*Please wait/)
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
