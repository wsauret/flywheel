import assert from "node:assert/strict"
import { test } from "node:test"
import { buildMemoryHostFixture } from "../../../test-support/budget-render-test-loader.js"
import { fakeRuntimeConnection } from "../../../test-support/runtime-connection-fixture.js"
import { feedChat, feedProject } from "../../../../../tests/helpers/feed-projects.js"
import { fakeLanes } from "../../../../../tests/helpers/fake-lanes.js"
import { accountHost } from "../rows/account-host-fixture.js"

const fixture: typeof import("../../tests/app-readiness-fixture.js") = await buildMemoryHostFixture(new URL("../../tests/app-readiness-fixture.tsx", import.meta.url), { focusTrap: true })
type Mounted = ReturnType<typeof fixture.mountAppReadiness>
const find = (mounted: Mounted, name: string) => mounted.elements().find(node => String(node.properties.class).split(" ").includes(name))

test("revocation closes a decision and releases its temporary connection", async () => {
  const host = accountHost()
  const pending = Promise.withResolvers<ReturnType<typeof fakeRuntimeConnection>>()
  let pendingSignal: AbortSignal | undefined
  const mounted = fixture.mountAppReadiness({ phone: true, account: {
    ...host.account,
    attachDecision(_, signal) { pendingSignal = signal; return pending.promise },
  } })
  try {
    host.publish({ kind: "ready" })
    find(mounted, "decision-inbox-button")!.click()
    assert.match(mounted.text(), /No pending questions.*No unread stops/s)
    host.publish(
      { kind: "project", project: feedProject("other", [], { chats: { kind: "reading" } }) },
      { kind: "chat", project: "other", chat: feedChat("urgent", { question: { openedAt: 4 } }) },
      { kind: "project", project: feedProject("other", []) },
    )
    mounted.elements().find(node => node.tag === "button" && mounted.textOf(node) === "Answer here")!.click()
    host.revoke()
    assert.ok(pendingSignal?.aborted)
    let reads = 0
    pending.resolve(fakeRuntimeConnection({ onQuery() { reads++ } }))
    await Bun.sleep(1)
    assert.equal(reads, 0)
    assert.equal(find(mounted, "decision-message"), undefined)
    assert.equal(mounted.needsYou.at(-1), 0)
  } finally { mounted.dispose() }
})

test("same-id decisions keep separate drafts; Escape and Open session never settle one", async () => {
  const host = accountHost()
  const opened: unknown[] = []
  const writes: unknown[] = []
  const connection = fakeRuntimeConnection({
    queries: {
      questionSnapshot: () => ({ snapshotPosition: 1, views: [{ sessionId: "shared", view: {
        kind: "question", toolUseId: "pick", timestamp: 4, questions: [
          { question: "Which?", multiSelect: false, choices: [{ kind: "option", choiceId: "red", label: "Red" }] },
        ],
      } }] }),
    },
    onDispatch(value) { writes.push(value) },
  })
  const mounted = fixture.mountAppReadiness({ phone: true, account: {
    ...host.account, async attachDecision() { return connection },
    async open(id, target) { opened.push([id, target]) },
  } })
  const buttons = (label: string) => mounted.elements().filter(node => node.tag === "button" && mounted.textOf(node) === label)
  try {
    for (const project of ["left", "right"]) host.publish(
      { kind: "project", project: feedProject(project, [], { chats: { kind: "reading" } }) },
      { kind: "chat", project, chat: feedChat("shared", { question: { openedAt: 4 } }) },
      { kind: "project", project: feedProject(project, []) },
    )
    host.publish({ kind: "ready" })
    find(mounted, "decision-inbox-button")!.click()
    for (const action of ["Answer here", "Open session"]) {
      assert.deepEqual(buttons(action).map(node => node.properties["aria-label"]), [`${action}: shared (left)`, `${action}: shared (right)`])
    }
    buttons("Answer here")[0]!.click()
    await Bun.sleep(1)
    buttons("Red")[0]!.click()
    const escape = find(mounted, "question-panel")!.properties.onKeyDown
    assert.ok(typeof escape === "function")
    escape({ key: "Escape", preventDefault() {}, stopPropagation() {} })
    assert.ok(!find(mounted, "question-panel"))
    buttons("Answer here")[1]!.click()
    await Bun.sleep(1)
    assert.equal(buttons("Red")[0]!.properties["aria-checked"], false)
    buttons("Back").at(-1)!.click()
    buttons("Open session")[1]!.click()
    assert.deepEqual(opened, [["right", { kind: "session", sessionId: "shared" }]])
    assert.deepEqual(writes, [])
  } finally { mounted.dispose() }
})

test("the phone inbox answers a closed chat in place and holds its form across refresh and Back", async () => {
  const host = accountHost()
  const attachments: [string, AbortSignal][] = []
  const writes: unknown[] = []
  const images: string[] = []
  const lanes = fakeLanes()
  let preflight: Promise<void> | undefined
  const connection = fakeRuntimeConnection({
    queries: {
      questionSnapshot: async ({ sessionIds }) => {
        await preflight
        return { snapshotPosition: 1, views: sessionIds.map(sessionId => ({ sessionId, view: {
          kind: "question", toolUseId: "pick", timestamp: 5, questions: [
            { question: "Which color?", multiSelect: false, image: { mediaType: "image/png", width: 20, height: 20 }, choices: [{ kind: "option", choiceId: "red", label: "Red" }, { kind: "option", choiceId: "blue", label: "Blue" }] },
            { question: "Which fruit?", multiSelect: true, choices: [{ kind: "option", choiceId: "apple", label: "Apple" }] },
          ],
        } })) }
      },
      questionImage: ({ sessionId }) => { images.push(sessionId); return { kind: "missing" } },
    },
    mutations: { "question.answer": () => ({ ok: true }) },
    onDispatch(value) { writes.push(value) },
  }, lanes.client)
  const mounted = fixture.mountAppReadiness({ phone: true, account: {
    ...host.account,
    machineName: "dev (a-very-long-machine-name-for-the-narrow-phone)",
    async attachDecision(id, signal) { attachments.push([id, signal]); return connection },
  } })
  const button = (label: string) => {
    const result = mounted.elements().findLast(node => node.tag === "button" && mounted.textOf(node) === label)
    assert.ok(result, label)
    return result
  }
  try {
    const ask = feedChat("closed", { title: "Choose a color", question: { openedAt: 5, line: "Which color?" } })
    host.publish(
      { kind: "project", project: feedProject("other", [], { chats: { kind: "reading" } }) },
      { kind: "chat", project: "other", chat: ask },
      { kind: "chat", project: "other", chat: feedChat("done", { stopped: { ending: { kind: "completed" }, stoppedAt: 8, stopKey: "end", firstLine: "Done" } }) },
      { kind: "project", project: feedProject("other", [], { label: "same" }) },
      { kind: "project", project: feedProject("project", [], { label: "same" }) },
      { kind: "ready" },
    )
    const subtitle = find(mounted, "toolbar-subtitle")!
    assert.equal(mounted.textOf(subtitle), "a-very-long-machine-name-for-the-narrow-phone, 2 projects")
    assert.equal(subtitle.properties.title, mounted.textOf(subtitle))
    const list = find(mounted, "rail-list")!
    list.scrollTop = 72
    const card = find(mounted, "session-answer")
    assert.ok(card)
    find(mounted, "decision-inbox-button")?.click()
    assert.match(mounted.text(), /Decisions.*Choose a color.*other · same.*Answer here.*Open session.*Unread stops.*Done/s)
    assert.equal(attachments.length, 0)
    const open = button("Answer here")
    open.click()
    await Bun.sleep(1)
    assert.deepEqual(attachments.map(([id]) => id), ["other"])
    assert.deepEqual(images, ["closed"])
    const pick = button("Red")
    pick.click()
    lanes.open()
    assert.equal(button("Skip").properties["aria-disabled"], "true")
    button("Skip").click()
    await Bun.sleep(1)
    assert.equal(writes.length, 0)
    assert.ok(button("Red") === pick)
    host.publish({ kind: "chat", project: "other", chat: { ...ask, title: "Choose again" } })
    assert.ok(button("Red") === pick && button("Answer here") === open)
    assert.match(mounted.text(), /Choose again/)
    button("Back").click()
    assert.equal(lanes.listeners, 0)
    assert.ok(attachments[0]![1].aborted)
    assert.deepEqual(writes, [])
    open.click()
    await Bun.sleep(1)
    assert.equal(button("Red").properties["aria-checked"], true)
    const checking = Promise.withResolvers<void>()
    preflight = checking.promise
    button("Apple").click()
    const answer = button("Answer")
    answer.click()
    button("Blue").click()
    answer.click()
    assert.equal(answer.properties["aria-busy"], true)
    assert.equal(button("Red").properties["aria-checked"], true)
    button("Back").click()
    checking.resolve()
    open.click()
    await Bun.sleep(1)
    assert.equal(writes.length, 0)
    button("Apple").click()
    const gate = Promise.withResolvers<void>()
    preflight = gate.promise
    const skip = button("Skip")
    skip.click()
    button("Blue").click()
    skip.click()
    assert.equal(button("Red").properties["aria-checked"], true)
    assert.equal(button("Blue").properties["aria-checked"], false)
    assert.equal(skip.properties["aria-busy"], true)
    assert.equal(writes.length, 0)
    gate.resolve()
    await Bun.sleep(1)
    assert.deepEqual(writes, [{ type: "question.answer", sessionId: "closed", toolUseId: "pick", answers: {
      "Which color?": { kind: "choice", selections: [{ choiceId: "red" }], text: "Red" },
    } }])
    button("Back").click()
    open.click()
    await Bun.sleep(1)
    host.publish({ kind: "chat", project: "other", chat: { ...ask, question: { openedAt: 6 } } })
    assert.match(mounted.text(), /no longer pending/)
    assert.ok(attachments.at(-1)![1].aborted)
    button("Skip").click()
    button("Back").click()
    button("Back").click()
    assert.equal(writes.length, 1)
    assert.ok(find(mounted, "session-answer") === card)
    assert.equal(list.scrollTop, 72)
  } finally { mounted.dispose() }
})
