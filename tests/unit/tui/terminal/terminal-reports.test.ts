import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import { createTerminalReports } from "../../../../src/tui/terminal/terminal-reports.js"
import type { NeedsYou } from "../../../../src/protocol/client/session/needs-you.js"
import { reportedNeeds } from "../../../../src/tui/shell/terminal/terminal-attention.js"
import type { NativeOutput } from "../../../../src/tui/terminal/terminal-writer.js"
import { createQuestionCache } from "../../../../src/tui/hooks/state/sessions/create-question-cache.js"
import { createRuntimeUiPatchSequencer } from "../../../../src/orchestration/app-service/projections/runtime-ui-patch-sequencer.js"
import type { AttachedRuntimeClient, FrontendEvent } from "../../../../src/protocol/runtime/app-service-types.js"
import { questionCursor, type PendingQuestionView } from "../../../../src/protocol/session/question-protocol-types.js"
import { statusCursor } from "../../../../src/protocol/session/status-protocol-types.js"
import { unreadChatsCursor, type StoppedChat } from "../../../../src/protocol/session/unread-protocol-types.js"
import type { RuntimeSessionDetailView } from "../../../../src/protocol/session/session-detail-protocol-types.js"
import type { AccountFeedChat } from "../../../../src/protocol/rpc/account-feed.js"
import { feedChat, feedProject } from "../../../helpers/feed-projects.js"
import { catalogRow } from "../../../helpers/session-catalog.js"
import { PROJECT } from "../../../helpers/terminal-places.js"
import { fakeLanes, LANE_BREAK } from "../../../helpers/fake-lanes.js"
import { runtimeQuery } from "../../../helpers/runtime-dispatch.js"

const settle = () => new Promise<void>((resolve) => { setImmediate(resolve) })
const question = (toolUseId: string): PendingQuestionView => ({ kind: "question", toolUseId, questions: [], timestamp: 0 })
const detailView = (sessionId: string): RuntimeSessionDetailView => ({
  id: sessionId, source: "durable", kind: "chat", conversationId: "conv", budget: null, row: catalogRow(sessionId, `Session ${sessionId}`),
  status: {
    activity: "absent", activityStartedAt: null, settledOutputPosition: null, connectionState: "connected",
    activeSubagentCount: 0, activeBackgroundCommands: [], activeForegroundBashToolCallIds: [], processorHeldToolCallIds: [],
    waitingOnBackgroundWork: false, startedAt: 0,
    streamingStartedAt: null, accumulatedActiveMs: 0, compactionStartedAt: null, replyWaits: [],
  },
})

/** A runtime that answers question reads from `waiting`, the unread set read
 *  from `stopped`, and the session detail read with the session's title, and
 *  broadcasts live patches. */
function fakeRuntime(waiting: ReadonlyMap<string, PendingQuestionView>, stopped: StoppedChat[] = []) {
  let sequencer = createRuntimeUiPatchSequencer()
  const listeners = new Set<(event: FrontendEvent) => void>()
  const lanes = fakeLanes()
  const detailReads: string[] = []
  const query = runtimeQuery({
    questionSnapshot: async (request) => ({ views: request.sessionIds.map((sessionId) => ({ sessionId, view: waiting.get(sessionId) ?? null })), snapshotPosition: sequencer.snapshotPosition({ kind: "workspace", domains: ["question"] }) }),
    sessionDetail: async (request) => {
      detailReads.push(request.sessionId)
      return { view: detailView(request.sessionId) }
    },
    unreadChatsSnapshot: async () => ({ stopped, unread: [], turns: {}, snapshotPosition: sequencer.snapshotPosition({ kind: "cursor", cursor: unreadChatsCursor() }) }),
  })
  const emit = (event: FrontendEvent) => { for (const listener of listeners) listener(event) }
  // Before a client attaches, the runtime publishes to no one.
  const publish = (patch: Parameters<typeof sequencer.publish>[0]) => { emit({ type: "patch", patch: sequencer.publish(patch) }) }
  const client = {
    query,
    subscribe: (listener: (event: FrontendEvent) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    onLane: lanes.onLane,
  } satisfies Pick<AttachedRuntimeClient, "query" | "subscribe" | "onLane">
  return {
    client, detailReads,
    ask(sessionId: string, toolUseId: string) { publish({ cursor: questionCursor(sessionId), payload: { kind: "question.updated", question: question(toolUseId) } }) },
    answer(sessionId: string) { publish({ cursor: questionCursor(sessionId), payload: { kind: "question.removed" } }) },
    /** Publishes the set as `next`, announcing the stops in `newStops`. */
    stop(next: readonly StoppedChat[], newStops: readonly StoppedChat[] = []) {
      stopped.splice(0, stopped.length, ...next)
      publish({ cursor: unreadChatsCursor(), payload: { kind: "unreadChats.changed", places: { stopped: next, unread: [] }, turns: {}, newStops } })
    },
    unrelated(sessionId: string) { publish({ cursor: statusCursor(sessionId), payload: { kind: "status.removed" } }) },
    reconnect() { lanes.end(); emit(LANE_BREAK); lanes.open() },
    /** The runtime restarts, and its positions start again. */
    restart() { lanes.end(); emit(LANE_BREAK); sequencer = createRuntimeUiPatchSequencer(); lanes.open() },
  }
}

const NO_ONE: NeedsYou = { rows: [], unread: new Set(), count: 0 }
const ROWS = new Map<string, { readonly title: string; readonly shortTitle?: string }>([
  ["plan", { title: "Plan the release in full", shortTitle: "Plan release" }],
  ["fix", { title: "Fix the bug" }],
  ["ctrl", { title: "Control", shortTitle: "Line\none\ttwo" }],
])

/** Mounts the terminal's question cache and its reports on one client, as
 *  the shell does, so a cache read and a page share the client's lane. The
 *  output accepts every write and records it as text. */
function mount(runtime: ReturnType<typeof fakeRuntime>, options: { readonly beforeFrame?: boolean; readonly pending?: boolean; readonly desktopOnly?: boolean; readonly inFront?: () => boolean; readonly paging?: boolean; readonly chatTitle?: string; readonly output?: NativeOutput } = {}) {
  return createRoot((dispose) => {
    const questions = createQuestionCache({ appService: runtime.client })
    const [paging, setPaging] = createSignal(options.paging ?? true)
    const [needsYou, setNeedsYou] = createSignal(NO_ONE)
    const [tabs, setTabs] = createSignal<readonly { title: string; isBusy: boolean }[]>([])
    const [desktopOnly, setDesktopOnly] = createSignal(options.desktopOnly ?? false)
    let listener: ((sequence: string) => void) | undefined
    const reply = (sequence: string) => listener?.(sequence)
    const renderer = { isDestroyed: false, subscribeOsc(handler: (sequence: string) => void) {
      listener = handler
      return () => { listener = undefined }
    } }
    const writes: string[] = []
    let rowReads = 0
    const needing = (): AccountFeedChat[] => needsYou().rows.map((need) => feedChat(need.sessionId, {
      title: "", ...ROWS.get(need.sessionId), ...(need.kind === "question" ? { question: { openedAt: need.since } } : { stopped: need.stopped }),
    }))
    const detect = createTerminalReports({
      output: options.output ?? { write: (bytes) => { writes.push(new TextDecoder().decode(bytes)); return true }, idle: async () => {} },
      renderer,
      desktopOnly,
      needsYou: (accepts) => reportedNeeds([feedProject("project", needing())], accepts),
      tabs,
      feed: { observe: () => () => {}, pagedProject: () => undefined },
      live: () => [{ id: PROJECT, client: runtime.client, name: "project", inFront: options.inFront ?? (() => true), paging, listed: (id) => id === "chat" || ROWS.has(id), row: (sessionId) => { rowReads += 1; return sessionId === "chat" ? { title: options.chatTitle ?? "Plan the release" } : ROWS.get(sessionId) } }],
    })
    if (!options.beforeFrame) detect()
    if (!options.pending) reply("\x1b]7501;?\x1b\\")
    // oxlint-disable-next-line no-control-regex -- the test reads back the escape sequence that it asserts
    const pageMatch = /^\x1b\]777;notify;([^;]*);([^\x07]*)\x07$/
    return {
      questions, detect, reply, subscribed: () => listener !== undefined, setDesktopOnly, setPaging, setNeedsYou, setTabs, dispose, renderer, writes,
      rowReads: () => rowReads,
      /** The pages written, as `title: body`. */
      calls: () => writes.flatMap((sequence) => { const match = pageMatch.exec(sequence); return match ? [`${match[1]}: ${match[2]}`] : [] }),
      pageSequences: () => writes.filter((sequence) => sequence.includes("]777;")),
      statuses: () => writes.filter((sequence) => sequence.includes("]7501;state=")),
    }
  })
}

const CHAT_PAGE = "Flywheel has a question: Plan the release"
const AGENT_PAGE = "Flywheel has a question: Session workflow-agent"

describe("terminal desktop pages", () => {
  test("a chat that stopped at attach pages no one; a stop that the set announces pages once with the words for finished", async () => {
    const runtime = fakeRuntime(new Map(), [{ sessionId: "chat", ending: { kind: "completed" }, stoppedAt: 0, stopKey: "earlier" }])
    const page = mount(runtime, { desktopOnly: true })
    try {
      await settle()
      runtime.stop([])
      const stop: StoppedChat = { sessionId: "chat", ending: { kind: "completed" }, stoppedAt: 1, stopKey: "answer-1" }
      runtime.stop([stop], [stop])
      runtime.stop([stop])
      await settle()
      expect(page.calls()).toEqual(["Flywheel: Plan the release finished"])
    } finally { page.dispose() }
  })


  test("only live questions trigger row reads and page once per question for chats and unopened agents", async () => {
    const runtime = fakeRuntime(new Map([["chat", question("waiting")]]))
    const page = mount(runtime, { desktopOnly: true })
    try {
      page.questions.ensureMany(["chat"])
      runtime.unrelated("chat")
      await settle()
      expect(page.questions.view("chat")?.toolUseId).toBe("waiting")
      expect(page.rowReads()).toBe(0)
      expect(runtime.detailReads).toEqual([])
      expect(page.calls()).toEqual([])
      runtime.answer("chat")
      runtime.ask("chat", "ask-1")
      runtime.ask("workflow-agent", "ask-2")
      runtime.ask("workflow-agent", "ask-2")
      await settle()
      expect(page.calls()).toEqual([CHAT_PAGE, AGENT_PAGE])
      expect(runtime.detailReads).toEqual(["workflow-agent"])
      runtime.answer("workflow-agent")
      runtime.ask("chat", "ask-3")
      runtime.ask("workflow-agent", "ask-4")
      await settle()
      expect(page.calls().slice(2)).toEqual([CHAT_PAGE, AGENT_PAGE])
    } finally { page.dispose() }
  })

  test("an unopened agent's next question pages after cold attach, reconnect and runtime restart", async () => {
    const runtime = fakeRuntime(new Map())
    runtime.ask("workflow-agent", "earlier")
    runtime.answer("workflow-agent")
    const page = mount(runtime, { desktopOnly: true })
    try {
      runtime.ask("workflow-agent", "ask-1")
      await settle()
      expect(page.calls()).toEqual([AGENT_PAGE])
      runtime.answer("workflow-agent")
      runtime.reconnect()
      await settle()
      runtime.ask("workflow-agent", "ask-2")
      await settle()
      expect(page.calls()).toEqual([AGENT_PAGE, AGENT_PAGE])
      runtime.answer("workflow-agent")
      runtime.restart()
      runtime.ask("workflow-agent", "ask-3")
      await settle()
      expect(page.calls()).toEqual([AGENT_PAGE, AGENT_PAGE, AGENT_PAGE])
    } finally { page.dispose() }
  })

  test("a question and a stop in a project behind page as in front, after the project's name", async () => {
    const runtime = fakeRuntime(new Map())
    let inFront = false
    const page = mount(runtime, { desktopOnly: true, inFront: () => inFront })
    try {
      const stop: StoppedChat = { sessionId: "chat", ending: { kind: "completed" }, stoppedAt: 1, stopKey: "answer-1" }
      runtime.stop([stop], [stop])
      runtime.ask("chat", "ask-1")
      await settle()
      inFront = true
      runtime.ask("chat", "ask-2")
      await settle()
      expect(page.calls()).toEqual(["Flywheel: project: Plan the release finished", "Flywheel has a question: project: Plan the release", CHAT_PAGE])
    } finally { page.dispose() }
  })

  test("pages no one while paging is off, and a question asked then stays a baseline once it turns on", async () => {
    const runtime = fakeRuntime(new Map())
    const page = mount(runtime, { desktopOnly: true, paging: false })
    try {
      runtime.ask("chat", "ask-1")
      await settle()
      page.setPaging(true)
      await settle()
      expect(page.calls()).toEqual([])
      runtime.ask("chat", "ask-2")
      await settle()
      expect(page.calls()).toEqual([CHAT_PAGE])
    } finally { page.dispose() }
  })
})

const tmux = process.env.TMUX
const sty = process.env.STY
beforeEach(() => {
  delete process.env.TMUX
  delete process.env.STY
})
afterEach(() => {
  if (tmux === undefined) delete process.env.TMUX
  else process.env.TMUX = tmux
  if (sty === undefined) delete process.env.STY
  else process.env.STY = sty
})

/** The page sequences that one question of the chat titled `title` writes. */
async function pageFor(title: string): Promise<string[]> {
  const runtime = fakeRuntime(new Map())
  const page = mount(runtime, { desktopOnly: true, chatTitle: title })
  try {
    runtime.ask("chat", "ask-1")
    await settle()
    return page.pageSequences()
  } finally { page.dispose() }
}

test("a page that arrives while the terminal refuses output is written once the output drains, before the latest status", async () => {
  const runtime = fakeRuntime(new Map())
  const idle = Promise.withResolvers<void>()
  const delivered: string[] = []
  let refuse = true
  const page = mount(runtime, {
    desktopOnly: true,
    output: {
      write: (bytes) => {
        if (refuse) return false
        delivered.push(new TextDecoder().decode(bytes))
        return true
      },
      idle: () => idle.promise,
    },
  })
  try {
    runtime.ask("chat", "ask-1")
    await settle()
    expect(delivered).toEqual([])
    refuse = false
    idle.resolve()
    await settle()
    expect(delivered).toEqual(["\x1b]7501;?\x1b\\", "\x1b]777;notify;Flywheel has a question;Plan the release\x07", "\x1b]7501;state=idle:app=flywheel\x1b\\"])
  } finally { page.dispose() }
})

describe("the desktop page sequence", () => {
  test("goes through the tmux passthrough inside tmux", async () => {
    process.env.TMUX = "/scratch/tmux-501/default,1,0"
    expect(await pageFor("Body")).toEqual(["\x1bPtmux;\x1b\x1b]777;notify;Flywheel has a question;Body\x07\x1b\\"])
  })

  test("collapses whitespace before truncating a 201-character body with an ellipsis", async () => {
    const body = `a   b\t\tc\n\nd${"x".repeat(194)}`
    expect(await pageFor(body)).toEqual([`\x1b]777;notify;Flywheel has a question;a b c d${"x".repeat(192)}…\x07`])
  })

  test("redacts a recognized credential in the body", async () => {
    const secret = ["sk", "proj", "aB3".repeat(12)].join("-")
    const [sequence] = await pageFor(`KEY=${secret}`)
    expect(sequence).toContain("[redacted secret]")
    expect(sequence).not.toContain(secret)
  })

  test("neutralizes OSC delimiters so the sequence cannot be broken or injected", async () => {
    // Each `;`, BEL, and ESC of the body becomes a space, so the body adds no
    // delimiter to the positional sequence and cannot end it or start another.
    expect(await pageFor("evil;\x07\x1b]0;injected")).toEqual(["\x1b]777;notify;Flywheel has a question;evil   ]0 injected\x07"])
  })
})

describe("the program status", () => {
  const asks = (sessionId: string) => ({ kind: "question", sessionId, since: 0 }) as const
  const stopped = (sessionId: string, ending: StoppedChat["ending"], since = 0) => ({ kind: "stopped", sessionId, since, stopped: { sessionId, ending, stoppedAt: since, stopKey: sessionId } }) as const
  const needing = (...rows: NeedsYou["rows"]): NeedsYou => ({ rows, unread: new Set(), count: rows.length })
  const report = (pairs: string) => `\x1b]7501;${pairs}\x1b\\`

  test("holds live pages until detection and routes listed chats through one status even before the waiting set catches up", async () => {
    const runtime = fakeRuntime(new Map())
    const page = mount(runtime, { pending: true, beforeFrame: true })
    try {
      runtime.ask("chat", "first")
      expect(page.writes).toEqual([])
      page.detect()
      page.reply("\x1b]11;rgb:00/00/00\x07")
      expect(page.writes).toEqual([report("?")])
      page.reply(report("?:states=idle,working,done,blocked,error:kinds=permission,question,auth"))
      await settle()
      expect(page.calls()).toEqual([])
      page.setNeedsYou(needing(asks("chat")))
      const done = stopped("fix", { kind: "completed" })
      runtime.stop([done.stopped], [done.stopped])
      page.setNeedsYou(needing(asks("chat"), done))
      expect(page.statuses().at(-1)).toBe(report("state=blocked:kind=question:app=flywheel:msg=MiBzZXNzaW9ucyBuZWVkIHlvdQ=="))
      runtime.answer("chat")
      const failure = stopped("plan", { kind: "failed", failure: "api_error" }, 1)
      runtime.stop([failure.stopped, done.stopped], [failure.stopped])
      page.setNeedsYou(needing(failure, done))
      expect(page.statuses().at(-1)).toContain("state=error:")
      runtime.ask("workflow-agent", "hidden")
      await settle()
      expect(page.calls()).toEqual([AGENT_PAGE])
      expect(page.subscribed()).toBe(false)
    } finally { page.dispose() }
  })

  test("partial support reports done but pages for errors and unsupported question kinds", async () => {
    const runtime = fakeRuntime(new Map())
    const page = mount(runtime, { pending: true })
    try {
      page.reply("\x1b]7501;?:states=idle,done,blocked:kinds=permission:future=yes\x07")
      const done = stopped("plan", { kind: "completed" })
      const failed = stopped("fix", { kind: "refused" })
      page.setNeedsYou(needing(asks("chat"), failed, done))
      runtime.ask("chat", "ask")
      runtime.stop([failed.stopped, done.stopped], [failed.stopped, done.stopped])
      await settle()
      expect(page.calls()).toEqual([CHAT_PAGE, "Flywheel: Fix the bug stopped on an error"])
      expect(page.statuses()).toEqual([report("state=idle:app=flywheel"), report("state=done:app=flywheel:msg=UGxhbiByZWxlYXNlIGZpbmlzaGVk")])
    } finally { page.dispose() }
  })

  test.each(["timeout", "?:states=done,,blocked", "?:kinds", "?:states="])("%s settles on desktop once and ignores late replies", async (reply) => {
    jest.useFakeTimers()
    const runtime = fakeRuntime(new Map())
    const page = mount(runtime, { pending: true })
    try {
      runtime.ask("fix", "answered")
      runtime.answer("fix")
      const done = stopped("plan", { kind: "completed" })
      runtime.stop([done.stopped], [done.stopped])
      runtime.ask("chat", "still-open")
      page.setNeedsYou(needing(asks("chat"), done))
      if (reply !== "timeout") page.reply(report(reply))
      jest.advanceTimersByTime(1000)
      await Promise.resolve()
      await Promise.resolve()
      page.reply(report("?"))
      expect(page.calls()).toEqual(["Flywheel: Plan the release in full finished", CHAT_PAGE])
      expect(page.statuses()).toEqual([])
      page.setPaging(false)
      runtime.ask("plan", "silent")
      expect(page.calls()).toHaveLength(2)
    } finally { page.dispose(); jest.useRealTimers() }
  })

  test("Desktop only clears the alert and pages new events without replaying existing questions", async () => {
    const runtime = fakeRuntime(new Map())
    const page = mount(runtime)
    try {
      page.setNeedsYou(needing(asks("chat")))
      runtime.ask("chat", "first")
      page.setDesktopOnly(true)
      runtime.ask("chat", "first")
      runtime.ask("chat", "second")
      await settle()
      expect(page.calls()).toEqual([CHAT_PAGE])
      expect(page.statuses().at(-1)).toBe(report("state=idle:app=flywheel"))
    } finally { page.dispose() }
  })

  test("disposal during detection drops pending work and detaches the listener", async () => {
    const runtime = fakeRuntime(new Map())
    const page = mount(runtime, { pending: true })
    runtime.ask("chat", "ask")
    page.dispose()
    page.reply(report("?"))
    await settle()
    expect(page.subscribed()).toBe(false)
    expect(page.writes).toEqual([report("?")])
  })

  test("wraps both detection and supported reports in tmux", () => {
    process.env.TMUX = "/scratch/tmux"
    const page = mount(fakeRuntime(new Map()))
    try {
      expect(page.writes).toEqual(["\x1bPtmux;\x1b\x1b]7501;?\x1b\x1b\\\x1b\\", "\x1bPtmux;\x1b\x1b]7501;state=idle:app=flywheel\x1b\x1b\\\x1b\\"])
    } finally { page.dispose() }
  })

  test("follows the first chat that needs the person, then busy open tabs, then idle, and sends a report only when it changes", () => {
    const page = mount(fakeRuntime(new Map()), { paging: false })
    try {
      page.setTabs([{ title: "Plan release", isBusy: true }, { title: "Fix the bug", isBusy: false }])
      page.setNeedsYou(needing(asks("plan"), stopped("fix", { kind: "completed" })))
      page.setNeedsYou(needing(asks("plan")))
      page.setNeedsYou(needing(asks("plan")))
      page.setNeedsYou(needing(stopped("plan", { kind: "completed" })))
      page.setNeedsYou(needing(stopped("fix", { kind: "failed", failure: "api_error" })))
      page.setNeedsYou(needing(stopped("fix", { kind: "refused" })))
      page.setNeedsYou(NO_ONE)
      page.setTabs([{ title: "Plan release", isBusy: true }, { title: "Fix the bug", isBusy: true }])
      page.setTabs([{ title: "Plan release", isBusy: false }, { title: "Fix the bug", isBusy: false }])
      expect(page.statuses()).toEqual([
        report("state=idle:app=flywheel"),
        report("state=working:app=flywheel:msg=UGxhbiByZWxlYXNlIGlzIHdvcmtpbmc="),
        report("state=blocked:kind=question:app=flywheel:msg=MiBzZXNzaW9ucyBuZWVkIHlvdQ=="),
        report("state=blocked:kind=question:app=flywheel:msg=UGxhbiByZWxlYXNlIGFza3MgYSBxdWVzdGlvbg=="),
        report("state=done:app=flywheel:msg=UGxhbiByZWxlYXNlIGZpbmlzaGVk"),
        report("state=error:app=flywheel:msg=Rml4IHRoZSBidWcgZmFpbGVk"),
        report("state=working:app=flywheel:msg=UGxhbiByZWxlYXNlIGlzIHdvcmtpbmc="),
        report("state=working:app=flywheel:msg=MiBzZXNzaW9ucyB3b3JraW5n"),
        report("state=idle:app=flywheel"),
      ])
    } finally { page.dispose() }
  })

  test("names a chat on one line, and a chat with no title as a chat", () => {
    const page = mount(fakeRuntime(new Map()), { paging: false })
    try {
      page.setNeedsYou(needing(stopped("ctrl", { kind: "completed" })))
      page.setNeedsYou(needing(stopped("deleted", { kind: "completed" })))
      expect(page.statuses().slice(1)).toEqual([
        report("state=done:app=flywheel:msg=TGluZSBvbmUgdHdvIGZpbmlzaGVk"),
        report("state=done:app=flywheel:msg=QSBzZXNzaW9uIGZpbmlzaGVk"),
      ])
    } finally { page.dispose() }
  })

  test("clears the record when the shell goes away, and writes nothing after the renderer is destroyed", () => {
    const shell = mount(fakeRuntime(new Map()), { paging: false })
    shell.setNeedsYou(needing(asks("plan")))
    shell.dispose()
    expect(shell.statuses().at(-1)).toBe(report("state=clear"))

    const destroyed = mount(fakeRuntime(new Map()), { paging: false })
    destroyed.renderer.isDestroyed = true
    destroyed.setNeedsYou(needing(asks("plan")))
    destroyed.dispose()
    expect(destroyed.statuses()).toEqual([report("state=idle:app=flywheel")])
  })
})
