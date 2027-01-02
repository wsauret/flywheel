import { describe, expect, it } from "bun:test"
import type { AnyBlock } from "../../../../../src/infra/substrate/events/output-blocks.js"
import { hydrateDerivedOutputRange } from "../../../../../src/orchestration/app-service/projections/output/transcript-queries.js"
import { indexOutputBlocks } from "../../../../../src/orchestration/session/conversation/transcript/branch-history-builder.js"
import { questionCursor } from "../../../../../src/protocol/session/question-protocol-types.js"
import { catalogRow } from "../../../../helpers/session-catalog.js"
import { question } from "../question/question-dock-fixture.js"
import { ALPHA, BETA, chatLine, click, terminals, waitUntil } from "./_terminal-shell-fixtures.js"
import { drawerTerminals, framesOf, LIST_LEFT } from "./_session-drawer-fixtures.js"

const drawerTerminal = drawerTerminals(terminals())
const waiting = (openedAt: number) => chatLine(ALPHA, "older", { title: "Older alpha chat", question: { openedAt } })
const explanation = { kind: "text", id: "entry:1:lead", timestamp: 0, content: Array.from({ length: 80 }, (_, i) => `Paragraph ${i} of the explanation`).join("\n\n") } as const

async function withQuestion(blocks: AnyBlock[] = [explanation, { ...question, timestamp: 0 }]) {
  const t = await drawerTerminal({ settings: { reduceMotion: true }, prepare({ alpha }) {
    // Unscripted reads never settle. Release the shared hydration slots as each chat comes to the front.
    const empty = ({ sessionIds }: { sessionIds: readonly string[] }) => ({ views: sessionIds.map(sessionId => ({ sessionId, view: null })), snapshotPosition: 0 })
    alpha.queries.budgetSnapshot = empty
    alpha.queries.statusSnapshot = empty
    alpha.queries.roleSnapshot = empty
    alpha.queries.experimentViewSnapshot = () => ({ experimentView: null, snapshotPosition: 0 })
    alpha.queries.persistentSnapshot = () => ({ mode: null, snapshotPosition: 0 })
    const emptyView = () => ({ view: null, snapshotPosition: 0 })
    alpha.queries.reviewSnapshot = emptyView
    alpha.queries.reviewTotalsSnapshot = () => ({ totals: null, snapshotPosition: 0 })
    alpha.queries.sideQuestionSnapshot = emptyView
    alpha.queries.sideQuestionRequestSnapshot = emptyView
    alpha.queries.questionSnapshot = ({ sessionIds }) => ({ views: sessionIds.map(sessionId => ({ sessionId, view: sessionId === "older" ? question : null })), snapshotPosition: 0 })
  } })
  const history = { ...indexOutputBlocks(blocks), consistencyToken: "v1" }
  t.alpha.queries.outputRange = ({ request }) => hydrateDerivedOutputRange(history, request)
  t.alpha.queries.outputWindow = async ({ request }) => ({ range: await hydrateDerivedOutputRange(history, request.range), totalBlocks: blocks.length, visibleMessageCount: 1, snapshotPosition: 0 })
  t.fed.send(waiting(question.timestamp))
  await t.settle()
  return t
}

describe("questions in the terminal session list", () => {
  for (const [width, height, paragraphs, fits] of [
    [120, 30, 1, true], [120, 30, 6, true], [120, 30, 12, false],
    [44, 20, 1, true], [44, 20, 3, true],
  ] as const) it(`shows the explanation above the dock: ${paragraphs} paragraphs at ${width}x${height}`, async () => {
    const t = await withQuestion([
      { ...explanation, id: "old", content: explanation.content.replaceAll("Paragraph", "History") },
      { kind: "userMessage", id: "request", timestamp: 0, content: "What are my options?", pending: false, injected: false },
      { ...explanation, content: explanation.content.split("\n\n").slice(0, paragraphs).join("\n\n") },
      question,
    ])
    t.resize(width, height)
    t.press("l")
    await waitUntil(t, "Choose a color")
    await t.settled()
    expect(t.screen()).toContain("Paragraph 0 of")
    if (fits) {
      expect(t.screen()).toContain(`Paragraph ${paragraphs - 1} of the explanation`)
      expect(t.screen()).not.toContain("Latest")
    }
  })

  it("opens the explanation with the choices, then keeps the reading place when the same question reopens", async () => {
    const t = await withQuestion()
    await t.open()
    const frames = framesOf(t)
    await click(t, "Older alpha chat")
    await waitUntil(t, "Choose a color")
    await t.settled()
    expect(t.screen()).toContain("Paragraph 0 of")
    expect(frames.find(frame => frame.includes("Paragraph"))).toContain("Paragraph 0 of")
    for (let i = 0; i < 5; i++) await t.mockMouse.scroll(20, 5, "down")
    await t.settled()
    const line = t.screen().match(/Paragraph \d+ of/)?.[0]
    expect(line).toBeDefined()
    expect(line).not.toBe("Paragraph 0 of")
    await t.open()
    expect(t.screen()).toContain("Needs you")
    expect(t.screen()).toContain("Older alpha chat")
    t.press("o")
    await waitUntil(t, "The words of alpha same.")
    t.press("l")
    await waitUntil(t, "Choose a color")
    await t.settled()
    expect(t.screen()).toContain(line!)
    expect(t.screen()).not.toContain("Paragraph 0 of")
  })

  it("opens a new question when the highlight brings a tab into view", async () => {
    const t = await withQuestion()
    t.beta.queries.outputWindow = t.alpha.queries.outputWindow!
    t.beta.publish({ cursor: questionCursor("same"), payload: { kind: "question.updated", question } })
    t.fed.send(chatLine(BETA, "same", { title: "Beta chat", question: { openedAt: question.timestamp } }))
    await t.open()
    t.mockInput.pressArrow("up")
    t.mockInput.pressArrow("up")
    await waitUntil(t, "Choose a color")
    await t.settled()
    expect(t.screen()).toContain("Search sessions")
    expect(t.screen()).toContain("Paragraph 0 of")
  })

  for (const inFront of [true, false]) it(`a question arriving ${inFront ? "in front keeps" : "behind replaces"} the earlier reading place`, async () => {
    const t = await withQuestion()
    t.alpha.queries.questionSnapshot = ({ sessionIds }) => ({ views: sessionIds.map(sessionId => ({ sessionId, view: null })), snapshotPosition: 0 })
    t.projects.places.setFront({ project: ALPHA, target: { kind: "session", sessionId: "older" } })
    await waitUntil(t, "Paragraph 79 of")
    const ask = () => t.alpha.publish({ cursor: questionCursor("older"), payload: { kind: "question.updated", question } })
    if (inFront) {
      ask()
      await waitUntil(t, "Choose a color")
    }
    t.press("o")
    await waitUntil(t, "The words of alpha same.")
    if (!inFront) ask()
    t.press("l")
    await waitUntil(t, "Choose a color")
    await t.settled()
    expect(t.screen()).toContain(inFront ? "Paragraph 79 of" : "Paragraph 0 of")
  })

  it("shows the explanation if a narrow drawer hid the chat when its question arrived", async () => {
    const t = await withQuestion()
    t.alpha.queries.questionSnapshot = ({ sessionIds }) => ({ views: sessionIds.map(sessionId => ({ sessionId, view: null })), snapshotPosition: 0 })
    t.projects.places.setFront({ project: ALPHA, target: { kind: "session", sessionId: "older" } })
    await waitUntil(t, "Paragraph 79 of")
    t.resize(44, 20)
    await t.open()
    t.alpha.publish({ cursor: questionCursor("older"), payload: { kind: "question.updated", question } })
    await t.settled()
    t.mockInput.pressEnter()
    await waitUntil(t, "Choose a color")
    await t.settled()
    expect(t.screen()).toContain("Paragraph 0 of")
  })

  it("starts at the reply when the question adds its own context line", async () => {
    const t = await withQuestion([explanation, { ...explanation, id: "context", content: "One decision is needed." }, question])
    t.press("l")
    await waitUntil(t, "Choose a color")
    await t.settled()
    expect(t.screen()).toContain("Paragraph 0 of")
    expect(t.screen()).not.toContain("One decision is needed.")
  })

  it("keeps the usual end when the question has no explanation", async () => {
    const t = await withQuestion([explanation, { kind: "thinking", id: "private", content: "private", timestamp: 0, status: "completed" }, question])
    t.press("l")
    await waitUntil(t, "Choose a color")
    await t.settled()
    expect(t.screen()).toContain("Paragraph 79 of")
  })

  for (const action of ["wait", "leave", "scroll"]) it(`lands only if the person waits for a missing question: ${action}`, async () => {
    const t = await withQuestion()
    const full = t.alpha.queries.outputWindow!
    const page = Promise.withResolvers<void>()
    let requested = false
    t.alpha.queries.outputWindow = async query => {
      if (query.request.range.anchor.kind === "residentSpan") {
        requested = true
        await page.promise
        return full(query)
      }
      const blocks = [{ ...explanation, id: "old", content: explanation.content.replaceAll("Paragraph", "History") }]
      return { range: await hydrateDerivedOutputRange({ ...indexOutputBlocks(blocks), consistencyToken: "old" }, query.request.range), totalBlocks: 1, visibleMessageCount: 1, snapshotPosition: 0 }
    }
    t.press("l")
    await waitUntil(t, "Choose a color")
    await t.settled()
    expect(requested).toBe(true)
    if (action === "leave") {
      t.press("o")
      await waitUntil(t, "The words of alpha same.")
    } else if (action === "scroll") {
      for (let i = 0; i < 4; i++) await t.mockMouse.scroll(20, 5, "up")
      await t.settled()
      expect(t.screen()).not.toContain("History 79 of")
    }
    page.resolve()
    await t.settled()
    if (action === "wait") {
      expect(t.screen()).toContain("Paragraph 0 of")
      return
    }
    expect(t.screen()).toContain(action === "leave" ? "The words of alpha same." : "History")
    expect(t.screen()).not.toContain("Paragraph")
  })

  for (const again of [false, true]) it(`opens on the current chat after the last skip${again ? " when it asks again" : ""}`, async () => {
    const t = await withQuestion()
    t.press("l")
    await waitUntil(t, "Choose a color")
    t.alpha.mutations["question.cancel"] = async () => ({ ok: true })
    t.mockInput.pressEscape()
    await t.settled()
    t.alpha.publish({ cursor: questionCursor("older"), payload: { kind: "question.removed" } })
    t.fed.send(again ? waiting(2) : chatLine(ALPHA, "older", { title: "Older alpha chat" }))
    await t.settled()
    await t.open()
    expect(t.lines().find(line => line[LIST_LEFT] === ">")).toContain("Older alpha chat")
    expect(t.screen().includes("Needs you")).toBe(again)
  })

  for (const timing of ["late reply", "late feed", "refusal"]) it(`returns to the right question after an answer: ${timing}`, async () => {
    const t = await withQuestion()
    t.press("l")
    await waitUntil(t, "Choose a color")
    t.alpha.setSessions(["same", "older", "other"].map(id => catalogRow(id, id)))
    t.fed.send(chatLine(ALPHA, "other", { title: "Other question", question: { openedAt: timing === "refusal" ? 2 : 0 } }))
    const reply = Promise.withResolvers<void>()
    t.alpha.mutations["question.answer"] = async () => {
      if (timing === "late reply") await reply.promise
      return timing === "refusal" ? { ok: false, error: "Answer refused" } : { ok: true }
    }
    t.mockInput.pressEnter()
    await t.settled()
    expect(t.alpha.commands.some(command => command.type === "question.answer")).toBe(true)
    const updateFeed = () => t.fed.send(chatLine(ALPHA, "older", { title: "Older alpha chat" }))
    if (timing !== "refusal") t.alpha.publish({ cursor: questionCursor("older"), payload: { kind: "question.removed" } })
    if (timing === "late reply") updateFeed()
    await t.settled()
    await t.open()
    const highlighted = () => t.lines().find(line => line[LIST_LEFT] === ">")
    expect(highlighted()).toContain(timing === "refusal" ? "Older alpha chat" : "Other question")
    if (timing === "refusal") return
    if (timing === "late feed") updateFeed()
    reply.resolve()
    await t.settled()
    expect(highlighted()).toContain("Other question")
    t.mockInput.pressEscape()
    await t.settled()
    await t.open()
    expect(highlighted()).toContain("Older alpha chat")
  })

  for (const action of ["answer", "skip"]) it(`${action} the fourth question, then open on the first of the five left without switching tabs`, async () => {
    const t = await withQuestion()
    t.press("l")
    await waitUntil(t, "Choose a color")
    await t.settled()
    expect(t.screen()).toContain("Paragraph 0 of")
    const others = [4, 3, 2, 0, -1].map(i => chatLine(ALPHA, `chat${i}`, { title: `Waiting chat ${i}`, question: { openedAt: i } }))
    t.alpha.setSessions(["same", "older", "chat4", "chat3", "chat2", "chat0", "chat-1"].map(id => catalogRow(id, id)))
    t.fed.send(...others)
    const accept = async () => ({ ok: true as const })
    t.alpha.mutations["question.answer"] = accept
    t.alpha.mutations["question.cancel"] = accept
    if (action === "answer") t.mockInput.pressEnter()
    else t.mockInput.pressEscape()
    await t.settle()
    expect(t.alpha.commands.some(command => command.type === (action === "answer" ? "question.answer" : "question.cancel"))).toBe(true)
    t.alpha.publish({ cursor: questionCursor("older"), payload: { kind: "question.removed" } })
    t.fed.send(chatLine(ALPHA, "older", { title: "Older alpha chat" }))
    await t.settled()
    expect(t.screen()).not.toContain("Response received")
    if (action === "skip") t.resize(44, 20)
    await t.open()
    expect(t.projects.places.front().target).toEqual({ kind: "session", sessionId: "older" })
    const left = action === "skip" ? 0 : LIST_LEFT
    const column = t.lines().map(line => line.slice(left)).join("\n")
    for (const i of action === "skip" ? [4] : [4, 3, 2, 0, -1]) expect(column).toContain(`Waiting chat ${i}`)
    expect(column).toMatch(/> .*Waiting chat 4/)
    t.mockInput.pressEscape()
    await t.settled()
    await t.open()
    expect(t.lines().find(line => line[left] === ">")).toContain("Older alpha chat")
  })
})
