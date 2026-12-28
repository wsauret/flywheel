import assert from "node:assert/strict"
import { describe, test } from "node:test"

import type { FrontendOutputBlock, FrontendToolEntry } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { StatusView } from "../../../../../src/protocol/session/status-protocol-types.js"
import { foldCallRows } from "../../../../../src/protocol/client/chat/transcript/tool-run-category.js"
import { rendered } from "./blocks-render-loader-fixture.js"
const { renderBlock, renderCompactRow, renderTurnFold, renderLocalMessage, tool } = rendered

test("a recorded model failure separates the provider's words from the remedy", () => {
  const message = "Request failed. Try again. Provider detail: Invalid <request>"
  const html = renderBlock({ kind: "system", id: "failure", level: "error", message, timestamp: 0 })
  assert.match(html, /Request failed\. Try again\..*<div class="provider-words">Invalid &lt;request>/)
  assert.doesNotMatch(html, /Provider detail:/)
})

test("returned input preserves the person's text in a whitespace-preserving notice", () => {
  const message = "Explorer finished before reading your message:\n\nrename `foo` to `bar`\n  keep  spacing"
  const notice: FrontendOutputBlock = { kind: "system", id: "returned-input:child:person:send", message, timestamp: 0 }
  const html = renderBlock(notice)
  const content = html.match(/<div class="block system\s+returned-input\s*">([\s\S]*?)<\/div>/)?.[1]
  assert.equal(content, message)
  assert.doesNotMatch(renderBlock({ ...notice, id: "ordinary-notice" }), /returned-input/)
})

test("a watch row shows a label naming the command above the command's lines, and an end row says how it ended above its unfinished line", () => {
  const html = renderBlock({ kind: "system", id: "watch:bash-bg-1:42", message: "ERROR one <x>\nERROR two", timestamp: 0, watch: { processId: "bash-bg-1", description: "tail -f app.log", kind: "event", dropped: 3 } })
  assert.match(html, /<div class="block system\s+watch">/)
  assert.match(html, /<div class="watch-label">watch · tail -f app.log · 3 dropped<\/div>/)
  assert.match(html, /<div class="watch-text">ERROR one &lt;x>\nERROR two<\/div>/)
  assert.doesNotMatch(html, /watch_event|user-message|watch-more/)

  const end = renderBlock({ kind: "system", id: "watch:bash-bg-1:end", message: "The watch reached its 300s deadline. It delivered 2 events.\npartial", timestamp: 0, watch: { processId: "bash-bg-1", description: "tail -f app.log", kind: "end" } })
  assert.match(end, /<div class="watch-label">watch ended · tail -f app.log<\/div><div class="watch-summary">The watch reached its 300s deadline\. It delivered 2 events\.<\/div><div class="watch-text">partial<\/div>/)
})

// PI-AGENT-159: a summarized watch event is one closed line that counts its new lines and opens to them, and its end
// row names the summary and says how the watch ended on a line that wraps.
test("a summarized watch row is one closed label that counts its lines, and its end row says how it ended", () => {
  const watch = { processId: "bash-bg-1", description: "gh pr checks 5576 --watch", summary: "Watch CI checks for PR 5576" }
  const event = { kind: "system", id: "watch:bash-bg-1:42", message: "build pass\nlint pending\n...(truncated)", timestamp: 0, watch: { ...watch, kind: "event" } } as const
  const html = renderBlock(event)
  // The marker of a cut event is not a line of the command's output.
  assert.match(html, /<button class="disclosure watch-head ?" aria-expanded="false"><span class="chevron">\u25b8<\/span><span class="watch-head-label">Watch CI checks for PR 5576<\/span><span class="watch-counts"> · 2 new lines<\/span><\/button>/)
  assert.doesNotMatch(html, /build pass|gh pr checks|watch-more/)
  assert.match(renderBlock(event, { openWatch: true }), /<div class="watch-text">build pass\nlint pending\n\.\.\.\(truncated\)<\/div>/)
  // A batch of one blank line opens to that line.
  assert.match(renderBlock({ ...event, message: "" }, { openWatch: true }), /<span class="watch-counts"> · 1 new line<\/span>[\s\S]*<div class="watch-text"> <\/div>/)
  const end = renderBlock({ kind: "system", id: "watch:bash-bg-1:end", message: "The watched command exited with code 0 after 2m. It delivered 4 events.", timestamp: 0, watch: { ...watch, kind: "end" } })
  assert.match(end, /<div class="disclosure watch-head static"><span class="chevron"><span class="marker-dot"><\/span><\/span><span class="watch-head-label">Watch CI checks for PR 5576<\/span>(<!--!\$-->)?<\/div>(<!--!\$-->)?<div class="watch-summary">The watched command exited with code 0 after 2m\. It delivered 4 events\.<\/div>/)
})

// PI-INTERACTION-198: a summarized shell row heads with its summary, set as prose, and its open body shows the command above the output.
test("a summarized shell row shows its summary in place of the command, and its open body shows the command above its output", () => {
  const entry = tool({ id: "bash-summary", name: "bash", action: "shell_exec", fileChangeKind: undefined, presentation: { name: "Bash", detail: "bun run test", summary: "Run the unit tests" }, content: "4 pass" })
  const collapsed = renderBlock(entry, { collapsed: true })
  assert.match(collapsed, /<span class="tool-detail tool-summary">Run the unit tests<\/span>/)
  assert.doesNotMatch(collapsed, /bun run test/)
  const open = renderBlock(entry)
  assert.match(open, /<span class="tool-detail tool-summary">Run the unit tests<\/span>/)
  assert.match(open, /<pre class="code tool-command">bun run test<\/pre>[\s\S]*4 pass/)
  assert.match(renderCompactRow(entry), /<span class="tool-detail\s+tool-summary\s*">Run the unit tests<\/span>/)
  // A running mutation is headed by its summary as prose too.
  const running = renderBlock({ ...entry, status: "pending", declaresMutation: true }, { collapsed: true })
  assert.match(running, /<span class="tool-title">Edit<\/span><span class="tool-detail tool-summary">Run the unit tests<\/span>/)
  // A row without a summary is unchanged: its command heads it in the code face and its body holds no command line.
  const plain = renderBlock({ ...entry, presentation: { name: "Bash", detail: "bun run test" } })
  assert.match(plain, /<span class="tool-detail\s*">bun run test<\/span>/)
  assert.doesNotMatch(plain, /tool-command|tool-summary/)
})

test("a long watch row shows its first lines and a disclosure that counts the rest", () => {
  const message = Array.from({ length: 50 }, (_, index) => `line ${index}`).join("\n")
  const html = renderBlock({ kind: "system", id: "watch:bash-bg-1:900", message, timestamp: 0, watch: { processId: "bash-bg-1", description: "tail -f app.log", kind: "event" } })
  assert.match(html, /line 19<\/div>/)
  assert.doesNotMatch(html, /line 20/)
  assert.match(html, /30 more lines/)
})

test("an answered question shows the image of the choice the person picked in a box sized before its bytes load", () => {
  const question = "Which mockup do you prefer?"
  const image = { mediaType: "image/png", width: 640, height: 480 }
  const html = renderBlock({
    kind: "question",
    toolUseId: "question-images",
    timestamp: 0,
    questions: [{ question, multiSelect: false, choices: [
      { kind: "option", choiceId: "light", label: "Light", image },
      { kind: "option", choiceId: "dark", label: "Dark", image },
      { kind: "freeform", label: "Other" },
    ] }],
    answers: { [question]: "Dark" },
    chosen: { [question]: ["dark"] },
  })
  const boxes = [...html.matchAll(/<button[^>]*class="question-image"[^>]*>/g)].map((match) => match[0])
  assert.equal(boxes.length, 1)
  assert.match(boxes[0]!, /aria-label="Loading image: Dark"/)
  assert.match(boxes[0]!, /aspect-ratio:\s*640 \/ 480/)
  assert.match(boxes[0]!, /--question-image-width:\s*640px/)
})

test("shell rows show the live tail over restored bodies until settled output replaces it", () => {
  const row = tool({ name: "bash", fileChangeKind: undefined, content: "Running in background as managed process" })
  for (const state of [{ status: "pending" }, { status: "completed", background: true }, { status: "completed", background: false }] as const) {
    const live = renderBlock({ ...row, ...state }, {
      streaming: { content: "latest command output" },
      body: { blockId: `tool:${row.id}`, content: "old hydrated output" },
      processStatus: {
        activeBackgroundCommands: [{ id: "process-1", toolUseId: row.id, description: "Shell", startedAtMs: 0 }],
        activeForegroundBashToolCallIds: [],
      },
    })
    assert.ok(live.includes("latest command output"))
    assert.ok(!live.includes("Running in background as managed process"))
    assert.ok(!live.includes("old hydrated output"))
    assert.match(live, /marker-dot live/)
    assert.match(live, />Stop</)
    assert.doesNotMatch(live, />Detach</)
  }

  const settled = renderBlock({ ...row, status: "completed", background: true, content: "finished command output" })
  assert.ok(settled.includes("finished command output"))
  assert.ok(!settled.includes("latest command output"))
  assert.doesNotMatch(settled, /marker-dot live|>Stop<|>Detach</)
})

test("saved questions and answers share a wrapping text region beside their bullet", async () => {
  const question = "Which approach should we use for the complete implementation?"
  const answer = Array.from({ length: 10 }, (_, i) => `  Keep line ${i} indented`).join("\n")
  const html = renderBlock({
    kind: "question",
    toolUseId: "question-wrap",
    timestamp: 0,
    questions: [{ question, header: "Plan", choices: [{ kind: "freeform", label: "Other" }], multiSelect: false }],
    answers: { [question]: answer },
  })
  assert.match(html, /class="question-record-text"><span class="tool-title">/)
  assert.ok(html.includes("Ask User"))
  assert.ok(html.includes(question))
  assert.ok(html.includes(answer))
  const css = await Bun.file(new URL("../../../styles/blocks.css", import.meta.url)).text()
  assert.match(css, /\.question-record-text\s*\{[^}]*min-width:\s*0;[^}]*overflow-wrap:\s*anywhere;/)
  assert.match(css, /\.question-record-text \.tool-detail\s*\{[^}]*display:\s*block;[^}]*white-space:\s*pre-wrap;/)
})

// The last line of a result is often a long note, such as the directories that a listing did not enter. This render
// cannot lay out, so the test holds the rule and what the rule selects: each text is a child of the row's body.
test("the text of an opened row wraps inside the row, so the note that ends a listing is never cut at its edge", async () => {
  const note = "Did not enter 14 artifact or ignored directories: node_modules/, dist/ and 12 more; name one in `cwd` to look inside it."
  const list = tool({ id: "list-1", name: "list", action: "list", fileChangeKind: undefined, status: "completed",
    presentation: { name: "List", detail: '"**/*.ts"' }, content: `2317 paths match.\n${note}` })
  const sent = tool({ id: "message-1", name: "message_session", fileChangeKind: undefined, status: "completed",
    presentation: { name: "Message to", detail: "Explorer" }, invocationBody: { content: note, filetype: "text", presentation: "disclosure" } })
  for (const html of [renderBlock(list), renderBlock(sent)]) {
    assert.match(html, /<div class="tool-body ?"[^>]*>(?:<!--!?\$-->)*<pre class="code">[^<]*look inside it\.<\/pre>/)
  }
  const css = await Bun.file(new URL("../../../styles/blocks.css", import.meta.url)).text()
  assert.ok(/\.tool-body > pre\.code\s*\{[^}]*white-space:\s*pre-wrap;[^}]*overflow-wrap:\s*anywhere;/.test(css), "blocks.css wraps the text of an opened row")
})

describe("running work reads as running", () => {
  test("subagent lines use the workflow glyph and one sentence for every settled and queued state", () => {
    const base = {
      kind: "agentGroup" as const, id: "states", toolUseId: "states", containerKind: "subagent" as const,
      label: "Explorer", description: "Inspect", model: "test", duration: 2000,
      timestamp: 0, children: [], totalToolCount: 1, linkUri: "flywheel://session/child",
      summary: "Found the cause", activity: { name: "Read", detail: "a.ts" },
    }
    const cases = [
      [{ status: "queued" }, "○", ""],
      [{ status: "completed" }, "✓", "Found the cause"],
      [{ status: "partial" }, "◐", "Partial: Found the cause"],
      [{ status: "paused", pausedBy: "person" }, "‖", "Interrupted by you"],
      [{ status: "paused", pausedBy: "agent" }, "‖", "Interrupted by the parent"],
      [{ status: "paused", pausedBy: "runtime" }, "‖", "Interrupted by Flywheel"],
      [{ status: "interrupted" }, "‖", "Interrupted"],
      [{ status: "stopped" }, "–", "Canceled"],
      [{ status: "cancelled" }, "–", "Canceled by the parent"],
    ] as const
    for (const [state, glyph, sentence] of cases) {
      const html = renderBlock({ ...base, ...state })
      const line = html.slice(html.indexOf('<div class="subagent-line'))
      assert.equal(textOf(line), `${glyph}${sentence}`)
      assert.doesNotMatch(line, /Read|a\.ts|workflow-card-time/)
    }
  })
  test("a retry is a full subagent row that keeps child-session navigation and states its failure message with the provider detail below it", () => {
    for (const status of ["active", "completed", "error"] as const) {
      const base = {
        kind: "agentGroup" as const, id: "retry-1", toolUseId: "retry-1", containerKind: "subagent" as const,
        label: "Explorer retry", description: "Inspect files", linkUri: "flywheel://session/child",
        children: Array.from({ length: 5 }, (_, i) => tool({ id: `operation-${i}`, name: "bash", presentation: { name: "Bash", detail: `operation-${i}` }, fileChangeKind: undefined })),
        totalToolCount: 5, timestamp: Date.now() - 3_600_000, duration: 7000, totalTokens: 900, model: "test-model",
      }
      const html = renderBlock(status === "error"
        ? { ...base, status, failure: { title: "Provider failed", message: "Provider refused the request", guidance: "Send a message to retry.", detail: "HTTP 500" } }
        : { ...base, status }, { reopened: true })
      assert.match(html, /Open this run/)
      assert.doesNotMatch(html.slice(0, html.indexOf("</button>")), /disclosure static|aria-expanded=/)
      assert.doesNotMatch(html, /<button[^>]*disabled/)
      assert.match(html, /marker-dot/)
      assert.equal(html.includes("marker-dot live"), status === "active", status)
      assert.ok(html.indexOf("marker-dot") < html.indexOf("Explorer retry"))
      assert.match(html, /Inspect files[\s\S]*class="agent-open">\u2197 Open<\/span>/)
      assert.match(html, /Explorer retry/)
      assert.match(html, /test-model/)
      assert.doesNotMatch(html, /operations/)
      assert.doesNotMatch(html, /tokens/)
      const duration = "7s"
      const summary = html.match(/<span class="subagent-header-parts[^"]*">([\s\S]*?)<\/button>/)?.[1]
      const corner = html.match(/<span class="row-duration">([\s\S]*?)<\/span><\/span>/)?.[1]
      assert.ok(summary)
      assert.ok(corner)
      assert.ok(!textOf(summary).includes(duration), "the web header keeps time in RowTime")
      assert.doesNotMatch(html, /class="workflow-card-time"/)
      assert.equal(textOf(corner), ` · ${duration}`, "the corner excludes inactive time")
      if (status === "active") {
        const episode = renderBlock({ ...base, status, activeStartedAt: 15000 }, { now: 20000 })
        const episodeCorner = episode.match(/<span class="row-duration">([\s\S]*?)<\/span><\/span>/)?.[1]
        assert.ok(episodeCorner)
        assert.doesNotMatch(episode, /class="workflow-card-time"/)
        assert.equal(textOf(episodeCorner), " · 12s")
        assert.match(html, /subagent-line/)
        assert.doesNotMatch(html, /agent-activity-preview|operation-[0-4]/)
      }
      if (status === "error") {
        assert.match(textOf(html), /✗Provider refused the requestHTTP 500/)
        assert.doesNotMatch(html, /Send a message to retry/)
      } else {
        assert.doesNotMatch(html, /tool-error/)
      }
    }
  })
  test("a running tool row with nothing to open is never dimmed and its marker pulses", () => {
    const row = tool({ id: "bash-1", name: "bash", presentation: { name: "Bash", detail: "bun test" }, status: "pending", fileChangeKind: undefined })
    const html = renderBlock(row)
    assert.doesNotMatch(html, /<button[^>]*disabled/)
    assert.match(html, /marker-dot live/)
    assert.doesNotMatch(html, />Detach</)
    const held = renderBlock(row, {
      processStatus: { activeBackgroundCommands: [], activeForegroundBashToolCallIds: [row.id] },
    })
    assert.match(held, />Detach</)
    assert.doesNotMatch(held, />Stop</)
    const completed = { ...row, status: "completed" as const, background: true }
    const quiet = renderBlock(completed, {
      collapsed: true,
      processStatus: { activeBackgroundCommands: [{ id: "process-1", toolUseId: row.id, description: "Shell", startedAtMs: 0 }], activeForegroundBashToolCallIds: [] },
    })
    assert.match(quiet, /marker-dot live/)
    assert.match(textOf(renderBlock(completed, {
      now: 12000,
      processStatus: { activeBackgroundCommands: [{ id: "process-1", toolUseId: row.id, description: "Shell", startedAtMs: 0 }], activeForegroundBashToolCallIds: [] },
    })), / · 12s/)
    assert.match(quiet, />Stop</)
    assert.doesNotMatch(quiet, /class="tool-body"|<button[^>]*disabled/)
    const settled = renderBlock(completed, { collapsed: true })
    assert.doesNotMatch(settled, /marker-dot live|>Stop<|>Detach</)
  })

  test("a command that waits for CPU keeps its live marker and its control until released", () => {
    const foreground = tool({ id: "bash-held", name: "bash", presentation: { name: "Bash", detail: "make all" }, status: "pending", fileChangeKind: undefined })
    const background = { ...foreground, id: "bash-background", status: "completed" as const, background: true }
    const managed = { id: "process-1", toolUseId: background.id, description: "Shell", startedAtMs: 0 }
    const waiting = /<span class="processor-wait">Waiting for CPU<\/span>/
    const heldForeground = renderBlock(foreground, {
      processStatus: { activeBackgroundCommands: [], activeForegroundBashToolCallIds: [foreground.id], processorHeldToolCallIds: [foreground.id] },
    })
    assert.match(heldForeground, waiting)
    assert.match(heldForeground, /marker-dot live/)
    assert.match(heldForeground, />Detach</)
    assert.doesNotMatch(heldForeground, /<button[^>]*disabled/)
    const heldBackground = renderBlock(background, {
      collapsed: true,
      processStatus: { activeBackgroundCommands: [managed], activeForegroundBashToolCallIds: [], processorHeldToolCallIds: [background.id] },
    })
    assert.match(heldBackground, waiting)
    assert.match(heldBackground, /marker-dot live/)
    assert.match(heldBackground, />Stop</)
    const released = renderBlock(background, {
      collapsed: true,
      processStatus: { activeBackgroundCommands: [managed], activeForegroundBashToolCallIds: [], processorHeldToolCallIds: [] },
    })
    assert.doesNotMatch(released, /processor-wait/)
    assert.match(released, /marker-dot live/)
    assert.match(released, />Stop</)
    // A command that has finished never waits, even before the status drops its id.
    assert.doesNotMatch(renderBlock(background, {
      collapsed: true,
      processStatus: { activeBackgroundCommands: [], activeForegroundBashToolCallIds: [], processorHeldToolCallIds: [background.id] },
    }), /processor-wait|marker-dot live/)
  })

  test("a settled tool row with nothing to open is static, not disabled", () => {
    const html = renderBlock(tool({ id: "list-1", name: "list", presentation: { name: "List", detail: "src" }, status: "completed", fileChangeKind: undefined }))
    assert.doesNotMatch(html, /<button[^>]*disabled/)
    assert.match(html, /disclosure static/)
    assert.doesNotMatch(html, /marker-dot live/)
  })

  test("an initializing subagent keeps its persona and hides partial details until ready", () => {
    const card = {
      kind: "agentGroup" as const, containerKind: "subagent" as const, id: "initializing", toolUseId: "initializing",
      label: "Explorer", description: "Find the fold", status: "pending" as const, timestamp: 1,
      children: [tool({ id: "read-preview", name: "read", presentation: { name: "Read", detail: "private-preview.ts" }, fileChangeKind: undefined })],
      totalToolCount: 1,
    }
    for (const partial of [card, { ...card, model: "gpt-6-astra high" }, { ...card, status: "active" as const, linkUri: "flywheel://session/child", activeStartedAt: 1 }]) {
      const html = renderBlock(partial)
      assert.match(textOf(html), /Explorer.*Initializing\.\.\./)
      assert.doesNotMatch(html, /Find the fold|gpt-6-astra|private-preview|Open/)
    }
    const ready = { ...card, status: "active" as const, linkUri: "flywheel://session/child", activeStartedAt: 1, model: "gpt-6-astra high", activity: { name: "Read", detail: "private-preview.ts" } }
    const readyHtml = renderBlock(ready)
    assert.doesNotMatch(readyHtml, /Initializing/)
    for (const detail of ["Explorer", "Find the fold", "gpt-6-astra high", "private-preview.ts", "Open"]) assert.ok(readyHtml.includes(detail))
    for (const preserved of [{ ...card, status: "queued" as const }, { ...card, status: "completed" as const }, { ...card, status: "interrupted" as const }, { ...ready, activeStartedAt: undefined, duration: 10 }]) {
      const preservedHtml = renderBlock(preserved)
      assert.doesNotMatch(preservedHtml, /Initializing/)
      assert.ok(preservedHtml.includes("Explorer"))
    }
  })

  test("a linked subagent draws its server-selected activity, not child tool rows or the parent's processes", () => {
    const card: FrontendOutputBlock = {
      kind: "agentGroup", id: "agent-1", toolUseId: "tu-1", containerKind: "subagent", label: "Implementer", description: "Generate",
      status: "active", linkUri: "flywheel://session/child-1", totalToolCount: 1, timestamp: Date.now(), activeStartedAt: Date.now(), model: "gpt-6-astra high",
      // A card lists its child's call under the card's suffix; the child's status names the call itself.
      children: [tool({ id: "reshape#agent-1", status: "completed", declaresMutation: true, presentation: { name: "Bash", detail: "python3 reshape.py" } })],
      activity: { name: "Edited", detail: "3 files" },
    }
    const processes = { activeBackgroundCommands: [{ id: "process", toolUseId: "reshape", description: "Shell", startedAtMs: 0 }], activeForegroundBashToolCallIds: [], processorHeldToolCallIds: [] }
    const childStatus: StatusView = { ...processes, activity: "generating", activityStartedAt: 0, settledOutputPosition: null, connectionState: "connected", activeSubagentCount: 0, waitingOnBackgroundWork: false, replyWaits: [], startedAt: 0, streamingStartedAt: null, accumulatedActiveMs: 0, compactionStartedAt: null }
    const live = renderBlock(card, { childStatus, now: 5_000 })
    assert.match(textOf(live), /●Edited 3 files/)
    assert.match(textOf(renderBlock(card, { childStatus: { ...childStatus, environmentLabel: "cloud" }, now: 5_000 })), /●cloud · Edited 3 files/)
    assert.match(textOf(renderBlock({ ...card, activeStartedAt: undefined }, { childStatus: { ...childStatus, environmentWait: "Starting machine" }, now: 5_000 })), /Initializing\.\.\..*Starting machine/)
    assert.doesNotMatch(live, /python3/)
    assert.doesNotMatch(live, /class="workflow-card-time"/)
    assert.match(live, /class="row-duration"/)
    for (const settled of [renderBlock(card), renderBlock(card, { processStatus: processes })]) {
      assert.match(textOf(settled), /Edited 3 files/)
      assert.doesNotMatch(settled, /bash command is running/)
      assert.doesNotMatch(settled, /live-time inline-time/)
    }
  })

  test("a linked subagent card shows the child's current model and effort", () => {
    const html = renderBlock({
      kind: "agentGroup",
      id: "agent-1",
      toolUseId: "tu-1",
      containerKind: "subagent",
      label: "General",
      description: "Own public output settlement",
      status: "active",
      children: [],
      totalToolCount: 0,
      model: "gpt-6-astra high",
      activeStartedAt: Date.now(),
      linkUri: "flywheel://session/child-1",
      timestamp: Date.now(),
    }, {
      roles: { assignments: { chat: { model: "wrong-chat", effort: "low" } }, serving: { slot: { kind: "role", roleId: "chat" }, selection: { model: "gpt-6-astra", effort: "medium" } } },
    })

    assert.match(html, /gpt-6-astra medium/)
    assert.doesNotMatch(html, /gpt-6-astra high/)
  })

})

describe("compact read rows", () => {
  test("an unmerged read names its file by basename, as the merged row and the terminal do", () => {
    const entry = tool({ id: "read-1", name: "read", action: "file_read", runCategoryOverride: "execute", presentation: { name: "Read", detail: "../backend/Services/PropertyRecord/Api.cs" }, linkUri: "file:///repo/backend/Services/PropertyRecord/Api.cs", status: "completed", fileChangeKind: undefined })
    const html = renderCompactRow(entry)
    assert.doesNotMatch(html, /execute-summary/)
    assert.doesNotMatch(renderBlock(entry), /execute-summary/)
    assert.match(html, /class="tool-detail\s*">Api\.cs</)
    assert.doesNotMatch(html, /PropertyRecord\/Api/)
  })

  test("a read that names a resource rather than a file keeps its identifier whole", () => {
    const html = renderCompactRow(tool({ id: "skill-1", name: "skill", action: "file_read", presentation: { name: "Load Skill", detail: "ship/SKILL.md" }, status: "completed", fileChangeKind: undefined }))
    assert.match(html, /class="tool-detail\s*">ship\/SKILL\.md</)
    assert.match(html, /tabindex="0"[^>]*aria-label="Load Skill ship\/SKILL\.md"/)
    assert.doesNotMatch(html, /<time[^>]*tabindex/)
  })

  test("an opened read offers its file's path as the way into the editor when the host opens files", () => {
    const read = tool({ id: "read-2", name: "read", action: "file_read", presentation: { name: "Read", detail: "docs/README.md" }, linkUri: "file:///repo/docs/README.md", content: "hello", status: "completed", fileChangeKind: undefined })
    assert.match(renderBlock(read, { canOpenFiles: true }), /<button[^>]+class="tool-file-path"[^>]*>README\.md</)
    assert.match(renderBlock(read), /<span class="tool-file-path">README\.md</)
  })

  test("a merged read run links each file it names when the host opens files", () => {
    const read = (id: string, path: string) => tool({ id, name: "read", action: "file_read", presentation: { name: "Read", detail: path }, linkUri: `file://${path}`, status: "completed", fileChangeKind: undefined })
    const [run] = foldCallRows([read("read-3", "/repo/a.ts:1-5"), read("read-4", "/repo/src/b.ts")])
    if (run === undefined) throw new Error("expected one read run")
    const html = renderCompactRow(run, () => {})
    assert.match(html, /<button[^>]+class="tool-file-link"[^>]*>a\.ts<\/button>, <button[^>]+class="tool-file-link"[^>]*>b\.ts</)
    assert.doesNotMatch(html, /tabindex="0"/)
    const withoutEditor = renderCompactRow(run)
    assert.match(withoutEditor, /tabindex="0"/)
    assert.doesNotMatch(withoutEditor, /tool-file-link/)
  })
})

describe("calls whose work waits", () => {
  test("a held message states why it waits as a notice on its row, alone and in a subagent card, never as a failure", () => {
    const held: FrontendToolEntry = {
      ...tool({ id: "message-1", name: "message_session", action: "ui_meta", presentation: { name: "Message to", detail: "Plan the release" }, fileChangeKind: undefined }),
      status: "blocked",
      statusMessage: "Held: nothing runs it now. It reads the message when it runs again.",
    }
    for (const html of [renderBlock(held), renderCompactRow(held)]) {
      assert.match(html, /<div class="tool-notice">Held: nothing runs it now\. It reads the message when it runs again\.<\/div>/)
      assert.doesNotMatch(html, /tool-error/)
    }
  })
})

describe("Executed summary limits", () => {
  test("scopes the clamp to Executed rows in normal and compact views", () => {
    const entry = tool({ name: "linear.save_issue", action: "shell_exec", fileChangeKind: undefined, runCategoryOverride: "execute", presentation: { name: "linear.save_issue", detail: "[description=one\n two]" } })
    for (const html of [renderBlock(entry), renderCompactRow(entry)]) {
      assert.match(html, /class="[^"]*execute-summary/)
      assert.match(html, /\[description=one two\]/)
    }
    const bash = tool({ name: "bash", action: "shell_exec", fileChangeKind: undefined, presentation: { name: "Bash", detail: "echo one\necho two" } })
    for (const html of [renderBlock(bash), renderCompactRow(bash)]) {
      assert.doesNotMatch(html, /execute-summary/)
      assert.match(html, /echo one\necho two/)
    }
  })
})

test("message times use absolute earlier-day dates, next-block durations and running elapsed", () => {
  const timestamp = new Date(2025, 0, 2, 16, 32).getTime()
  const message = { kind: "text" as const, id: "answer-clock", content: "Done", timestamp }
  const settled = renderBlock(message, { end: timestamp + 8000 })
  assert.match(textOf(settled), /2025 · .* · 8s/)
  assert.match(settled, /aria-label="Copy message"/)
  assert.match(textOf(renderBlock(tool({ timestamp, status: "pending" }), { now: timestamp + 12000 })), / · 12s/)
  assert.doesNotMatch(textOf(renderBlock(message)), / · \d+s/)
  assert.doesNotMatch(textOf(renderBlock(message, { end: timestamp })), / · 0s/)
  assert.doesNotMatch(settled, /tabindex=/)
})

/** The words a rendered fragment shows, without its markup. */
const textOf = (html: string) => html.replace(/<!--[\s\S]*?-->|<[^>]*>/g, "")

test("a settled turn shows its duration and date, adding work and failures only while folded", () => {
  const start = new Date(2025, 0, 2, 16, 32).getTime()
  const blocks: FrontendOutputBlock[] = [
    { kind: "userMessage", id: "person", content: "Do it", timestamp: start, pending: false, injected: false },
    tool({ name: "bash", action: "shell_exec", timestamp: start + 1000, exitCode: 1, fileChangeKind: undefined }),
    { kind: "text", id: "answer", content: "Done", timestamp: start + 481000 },
  ]
  const html = renderTurnFold(blocks)
  assert.match(textOf(html), /^▾Worked 8m 1s on [^:]*2025$/)
  assert.match(textOf(renderTurnFold(blocks, false)), /^▸Worked 8m 1s on [^:]*2025, ran a command, 1 failed$/)
  assert.doesNotMatch(html, /row-meta/)
  assert.doesNotMatch(html, /tool-group-failed/)
})

test("a sent message the runtime has not shown back reads as the person's message, queued or not delivered", () => {
  const input = { text: "look at this\n[Image #1]", attachments: [{ marker: "[Image #1]", mediaType: "image/png", data: "iVBORw0K" }] }
  const queued = renderLocalMessage({ id: "local-1", input, timestamp: 0, delivery: { kind: "sending" } })
  assert.match(queued, /class="block user pending\s*"/)
  assert.match(queued, /look at this/)
  assert.match(queued, /src="data:image\/png;base64,iVBORw0K"/)
  assert.match(queued, /class="user-delivery">Queued</)
  assert.doesNotMatch(queued, /Edit/)
  const adopted = renderBlock({ kind: "userMessage", id: "runtime", content: input.text, timestamp: 0, pending: true, injected: false, submissionIds: ["local-1"] })
  assert.match(adopted, /class="user-delivery">Queued</)
  const consumed = renderBlock({ kind: "userMessage", id: "runtime", content: input.text, timestamp: 0, pending: false, injected: false, submissionIds: ["local-1"] })
  assert.doesNotMatch(consumed, /user-delivery/)
  // Output the window does not show yet carries it: it reads as the runtime has it.
  const carried = renderLocalMessage({ id: "local-1", input, timestamp: 0, delivery: { kind: "accepted", position: 3 }, carried: { pending: false } })
  assert.doesNotMatch(carried, /pending|user-delivery/)
  assert.match(renderLocalMessage({ id: "local-1", input, timestamp: 0, delivery: { kind: "accepted", position: 3 }, carried: { pending: true } }), /class="user-delivery">Queued</)
  const failed = renderLocalMessage({ id: "local-1", input, timestamp: 0, delivery: { kind: "failed", error: "Disconnected" } })
  assert.doesNotMatch(failed, /pending/)
  assert.match(failed, /class="user-delivery failed"/)
  // A phone has no hover, so the cause is text, not a tooltip.
  assert.match(textOf(failed), /Not delivered: Disconnected/)
  assert.doesNotMatch(failed, /title=/)
  assert.match(failed, /aria-label="Edit the message that was not delivered"[^>]*>Edit</)
  // A send whose answer was lost says what the terminal says, not the transport's words.
  const unconfirmed = renderLocalMessage({ id: "local-1", input, timestamp: 0, delivery: { kind: "unconfirmed" } })
  assert.match(unconfirmed, /class="user-delivery failed"/)
  assert.match(textOf(unconfirmed), /Not confirmed/)
  assert.doesNotMatch(textOf(unconfirmed), /Not delivered/)
  assert.match(unconfirmed, />Edit</)
})

test("a person's message answers the tap: it never rises in, a queue dims only its words, and Edit is phone-sized", async () => {
  const css = await Bun.file(new URL("../../../styles/blocks.css", import.meta.url)).text()
  // A rise would flash the queued copy and replay when the runtime's own copy replaces it.
  assert.match(css, /\.block\.user\s*\{[^}]*animation:\s*none;/)
  assert.doesNotMatch(css, /\.block\.user\.pending\s*\{[^}]*opacity/)
  assert.match(css, /\.block\.user\.pending \.user-text,\s*\.block\.user\.pending \.user-images\s*\{[^}]*opacity:/)
  const coarse = [...css.matchAll(/@media \(pointer: coarse\)\s*\{([\s\S]*?)\n?\}\s*\}/g)].map((match) => match[1]).join("\n")
  assert.match(coarse, /\.user-delivery-edit\s*\{[^}]*min-height:\s*calc\(2 \* var\(--fw-s5\)\)/)
})


test("a message from another session names its sender above the text and the person's words below it", () => {
  const html = renderBlock({
    kind: "userMessage", id: "msg", content: "Use main.ts", timestamp: 1, pending: false, injected: false,
    from: { sessionId: "parent-1", name: "Plan the release", relation: "parent", personWords: "keep the tests green" },
  })
  const sender = html.indexOf(">From Plan the release (parent)<")
  const text = html.indexOf(">Use main.ts<")
  const person = html.indexOf(">From the person<")
  assert.ok(sender >= 0 && sender < text && text < person, html)
  assert.match(html, /class="block user\s+from-session"/)
  assert.match(html, /class="user-sender"/)
  assert.match(html, /class="user-person-words"/)
  assert.ok(html.includes(">keep the tests green<"))

  const own = renderBlock({ kind: "userMessage", id: "own", content: "Hello", timestamp: 1, pending: false, injected: false })
  assert.doesNotMatch(own, /user-sender/)
  assert.doesNotMatch(own, /from-session/)
})

for (const relation of ["child", "other"] as const) test(`a received ${relation} message uses a collapsed tool disclosure, with its words behind the arrow`, () => {
  const block = {
    kind: "userMessage" as const, id: "received", imageCount: 1, content: "Use main.ts", timestamp: 1, pending: false, injected: false,
    from: { sessionId: "sender", name: "Trace message rendering", relation, ...(relation === "other" ? {} : { typeLabel: "Explorer" }), personWords: "keep the tests green" },
  }
  const body = { blockId: "received", images: [{ mediaType: "image/png", data: "iVBORw0KGgo=" }] }
  const closed = renderBlock(block, { collapsed: true, body })
  assert.match(closed, /aria-expanded="false"/)
  assert.ok(textOf(closed).includes(relation === "other" ? "Message fromTrace message rendering" : "Message fromExplorer · Trace message rendering"), closed)
  assert.ok(!closed.includes("Use main.ts"), closed)
  assert.doesNotMatch(closed, /from-session/)
  const opened = renderBlock(block, { body })
  assert.match(opened, /aria-expanded="true"/)
  assert.ok(opened.includes("Use main.ts"), opened)
  assert.ok(opened.includes("keep the tests green"), opened)
  // The images of the message show behind the same arrow, once their body is hydrated (PI-INTERACTION-193).
  assert.ok(!closed.includes("data:image/png;base64,iVBORw0KGgo="))
  assert.ok(opened.includes("data:image/png;base64,iVBORw0KGgo="))
})

test("a Message to row opens the sent words without a delivery receipt", () => {
  const sent = tool({ name: "message_session", status: "completed", fileChangeKind: undefined,
    presentation: { name: "Message to", detail: "\u2699 Implement · Update server settings" },
    invocationBody: { content: "Use main.ts", filetype: "text", presentation: "disclosure" }, content: "Delivered" })
  const closed = renderBlock(sent, { collapsed: true })
  assert.match(closed, /aria-expanded="false"/)
  assert.ok(!closed.includes("Use main.ts") && !closed.includes("Delivered"), closed)
  const opened = renderBlock(sent)
  assert.ok(opened.includes("Use main.ts") && !opened.includes("Delivered"), opened)
  const omittedReceipt = renderBlock({ ...sent, content: undefined, contentOmittedLines: 1 })
  assert.ok(omittedReceipt.includes("Use main.ts") && !omittedReceipt.includes("more output lines"), omittedReceipt)
  const waitOnly = { ...sent, invocationBody: undefined, content: "Not waiting on Update server settings: it cannot answer now." }
  assert.ok(!renderBlock(waitOnly, { collapsed: true }).includes("Not waiting"))
  assert.ok(renderBlock(waitOnly).includes("Not waiting"))
  for (const outcome of [
    { ...sent, status: "error" as const, errorMessage: "Recipient finished" },
    { ...sent, status: "blocked" as const, statusMessage: "Message held" },
  ]) {
    const message = outcome.status === "error" ? outcome.errorMessage : outcome.statusMessage
    assert.ok(!renderBlock(outcome, { collapsed: true }).includes(message))
    assert.ok(renderBlock(outcome).includes(message))
  }
})
