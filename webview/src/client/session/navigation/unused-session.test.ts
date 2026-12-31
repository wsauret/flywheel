import assert from "node:assert/strict"
import { test } from "node:test"
import { createRoot, createSignal } from "solid-js"

import { createScreenStack } from "../../../app/screens/screen-stack.js"
import { memoryNavigation } from "../../../test-support/browser-history-fixture.js"
import { settle } from "../../../test-support/session-connection-fixture.js"
import { UNTITLED_SESSION_TITLE as UNTITLED } from "../../../../../src/protocol/runtime/untitled-session.js"
import { createComposerDrafts } from "../../../app/composer/drafts/composer-drafts.js"
import type { ComposerCheckpoint } from "../../input/input-reload-checkpoint.js"
import type { SessionViewOptions } from "../session-state.js"
import { createWorkspace } from "../client-workspace.js"
import { createHistoryPlaces } from "./history-place.js"
import { navigationConnection, type TailRead } from "./session-navigation-fixture.js"

/** The history entries that the page gave to another session. */
const reuses = () => { const given: string[] = []; return { given, reuseHistoryEntry: (gone: string, shown: string) => { given.push(`${gone} ${shown}`) } } }

/** An unused new session goes away when the person opens another one, and New
 *  session stays on the one in front (PI-INTERACTION-012). */

const said: TailRead = { blocks: [{ kind: "text", id: "answer", content: "Done", timestamp: 0 }], hasBefore: false }
const tail = (sessionId: string): TailRead => sessionId === "chat" || sessionId === "other" ? said : { blocks: [], hasBefore: false }

/** A page on `chat`, whose composer holds input while `typing` is true. */
async function page(options: Omit<Parameters<typeof navigationConnection>[0], "tail"> = {}, history: Pick<SessionViewOptions, "reuseHistoryEntry"> = {}) {
  const runtime = navigationConnection({ rows: ["chat", "other"], tail, createdTitle: UNTITLED, ...options })
  const session = createWorkspace({ connection: runtime.connection }).openView(history)
  const input = { typing: false }
  session.workspace.drafts.composing = () => input.typing
  await settle()
  assert.equal(session.sessionId, "chat")
  return { runtime, session, input, listed: () => session.workspace.sessions.map(({ id }) => id) }
}

const endings = ({ dispatched }: ReturnType<typeof navigationConnection>) => dispatched
  .flatMap((command) => command.type === "session.discard_transient" || command.type === "session.release" || command.type === "session.close" ? [`${command.type} ${command.sessionId}`] : [])

test("an unused new session goes when the person opens another one, and a session with content is never ended by leaving it", async () => {
  const { runtime, session, listed } = await page()
  try {
    await session.openNew()
    await settle()
    assert.deepEqual(listed(), ["chat", "other", "new-1"])
    await session.select("other")
    await settle()
    assert.equal(session.sessionId, "other")
    assert.deepEqual(listed(), ["chat", "other"])
    assert.deepEqual(session.notices, [])
    assert.deepEqual(endings(runtime), ["session.discard_transient new-1", "session.release new-1"])
  } finally { session.workspace.dispose() }
})

test("a new session that holds a draft or a message on its way stays when the person opens another one", async () => {
  for (const hold of [
    ({ input }: Awaited<ReturnType<typeof page>>) => { input.typing = true },
    ({ session }: Awaited<ReturnType<typeof page>>) => { session.workspace.drafts.inactive.set("new-1", { text: "later", attachments: [] }) },
    ({ session }: Awaited<ReturnType<typeof page>>) => session.send("hello"),
  ]) {
    const opened = await page()
    const { runtime, session, listed } = opened
    try {
      await session.openNew()
      await settle()
      await hold(opened)
      await session.select("other")
      await settle()
      assert.deepEqual(listed(), ["chat", "other", "new-1"])
      assert.deepEqual(endings(runtime), [])
    } finally { session.workspace.dispose() }
  }
})

test("an empty session that the person named keeps its Back entry, its place in memory, and its row", async () => {
  for (const name of [{ title: "Plan" }, { shortTitle: "Plan" }]) {
    const { given, reuseHistoryEntry } = reuses()
    const { runtime, session, listed } = await page({ createdName: name }, { reuseHistoryEntry })
    try {
      await session.openNew()
      await settle()
      await session.select("other")
      await settle()
      assert.deepEqual(listed(), ["chat", "other", "new-1"])
      assert.deepEqual([given, endings(runtime)], [[], []])
    } finally { session.workspace.dispose() }
  }
})

test("a session left before its transcript is read goes when the runtime finds it unused, and gives up its Back entry only when it is gone", async () => {
  for (const shownElsewhere of [[], ["blank"]]) {
    const { given, reuseHistoryEntry } = reuses()
    const read = Promise.withResolvers<void>()
    const { runtime, session, listed } = await page({ rows: ["chat", "other", "blank"], untitled: ["blank"], shownElsewhere, reading: (id) => id === "blank" ? read.promise : undefined }, { reuseHistoryEntry })
    try {
      const opening = session.select("blank")
      await session.select("other")
      await settle()
      assert.deepEqual(listed(), ["chat", "other", ...shownElsewhere])
      assert.ok(endings(runtime).includes("session.discard_transient blank"))
      assert.deepEqual(given, [])
      read.resolve()
      await opening
    } finally { read.resolve(); session.workspace.dispose() }
  }
})

test("a draft in an unused session that another client removes waits for the next new session, and one that the person deletes here goes with it", async () => {
  for (const elsewhere of [true, false]) {
    const { runtime, session } = await page()
    const drafts = createComposerDrafts(session.workspace.drafts.inactive, "chat", session.workspace.drafts.orphaned)
    const draft: ComposerCheckpoint["active"] = { text: "typed on the phone", attachments: [] }
    let shown = session.sessionId
    let box: ComposerCheckpoint["active"] = { text: "", attachments: [] }
    // What the composer does when the pane moves.
    session.onChange(() => {
      if (session.sessionId === shown) return
      shown = session.sessionId
      box = drafts.move(shown, box, session.destination.created === true) ?? { text: "", attachments: [] }
    })
    try {
      await session.openNew()
      await settle()
      box = draft
      if (elsewhere) runtime.deletedElsewhere("new-1")
      else await session.workspace.remove("new-1")
      await settle()
      assert.notEqual(session.sessionId, "new-1")
      assert.equal(box.text, "")
      await session.openNew()
      await settle()
      assert.deepEqual([session.sessionId, box.text], ["new-2", elsewhere ? draft.text : ""])
    } finally { session.workspace.dispose() }
  }
})

test("a restored draft whose session went while the page was away waits for the next new session, however the person returns", async () => {
  for (const back of ["row", "New session"]) {
    const { session } = await page()
    const drafts = createComposerDrafts(session.workspace.drafts.inactive, "chat", session.workspace.drafts.orphaned)
    const none: ComposerCheckpoint["active"] = { text: "", attachments: [] }
    // No catalog lists a subagent, so an unlisted session can still be there.
    drafts.adopt({ sessionId: "removed", active: { text: "typed before it slept", attachments: [] }, drafts: { child: { text: "to the agent", attachments: [] } }, questions: {} })
    let shown = session.sessionId
    let box = none
    session.onChange(() => {
      if (session.sessionId === shown) return
      shown = session.sessionId
      box = drafts.move(shown, box, session.destination.created === true) ?? none
    })
    try {
      if (back === "row") {
        await session.select("other")
        await settle()
        assert.equal(box.text, "")
      }
      await session.openNew()
      await settle()
      assert.deepEqual([session.sessionId, box.text], ["new-1", "typed before it slept"])
      assert.deepEqual([...session.workspace.drafts.inactive.keys()], ["child"])
    } finally { session.workspace.dispose() }
  }
})

test("each unseen draft is asked about once, and only a failed read asks again", async () => {
  const unreadable = ["child"]
  const { runtime, session } = await page({ unreadable })
  session.workspace.drafts.inactive.set("child", { text: "to the agent", attachments: [] })
  const openAnother = async () => {
    await session.openNew()
    await session.select("other")
    await settle()
  }
  try {
    await openAnother()
    unreadable.length = 0
    for (let turn = 0; turn < 3; turn++) await openAnother()
    assert.deepEqual(runtime.opened, ["new-1", "new-2", "new-3", "new-4"])
    assert.deepEqual(runtime.detailQueries, ["child", "child"])
    assert.deepEqual([...session.workspace.drafts.inactive.keys()], ["child"])
  } finally { session.workspace.dispose() }
})

test("a new session that another client shows stays listed and opens again", async () => {
  const { session, listed } = await page({ shownElsewhere: ["new-1"] })
  try {
    await session.openNew()
    await session.select("other")
    await settle()
    assert.deepEqual(listed(), ["chat", "other", "new-1"])
    await session.select("new-1")
    await settle()
    assert.deepEqual([session.sessionId, session.opening], ["new-1", undefined])
  } finally { session.workspace.dispose() }
})

test("a new session that the person left before the runtime created it goes too, unless a message waits for it", async () => {
  for (const [message, kept] of [[undefined, []], ["hello", ["new-1"]]] as const) {
    const gate = Promise.withResolvers<void>()
    const { runtime, session, listed } = await page({ open: () => gate.promise })
    try {
      const opening = session.openNew()
      const sending = message === undefined ? undefined : session.send(message)
      await session.select("other")
      gate.resolve()
      await Promise.all([opening, sending])
      await settle()
      assert.deepEqual(runtime.opened, ["new-1"])
      assert.deepEqual(listed(), ["chat", "other", ...kept])
    } finally { gate.resolve(); session.workspace.dispose() }
  }
})

test("New session stays on an unused one in front, and opens another from one that holds a draft or that the person named", async () => {
  for (const [createdTitle, typing, opened] of [[UNTITLED, false, ["new-1"]], [UNTITLED, true, ["new-1", "new-2"]], ["Plan", false, ["new-1", "new-2"]]] as const) {
    const { runtime, session, input } = await page({ createdTitle })
    try {
      await session.openNew()
      await settle()
      input.typing = typing
      const again = session.openNew()
      assert.equal(session.sessionId, opened.length === 1 ? "new-1" : undefined)
      await again
      await settle()
      assert.deepEqual(runtime.opened, opened)
      assert.equal(session.sessionId, opened.at(-1))
    } finally { session.workspace.dispose() }
  }
})

test("a tap on the row of an unused session that is going away leaves the pane where it is", async () => {
  const gate = Promise.withResolvers<void>()
  const { session, listed } = await page({ discard: () => gate.promise })
  try {
    await session.openNew()
    await settle()
    await session.select("other")
    assert.ok(listed().includes("new-1"), "the row waits for the runtime")
    await session.select("new-1")
    assert.equal(session.sessionId, "other")
    gate.resolve()
    await settle()
    assert.deepEqual([session.sessionId, session.opening, listed()], ["other", undefined, ["chat", "other"]])
    assert.deepEqual(session.notices, [])
  } finally { gate.resolve(); session.workspace.dispose() }
})

test("on the phone, Back from the session opened after an unused one goes to the list, and Forward returns to it", async () => {
  const memory = memoryNavigation()
  const runtime = navigationConnection({ rows: ["chat", "other"], tail, createdTitle: UNTITLED })
  const places = createHistoryPlaces(memory.navigation, undefined)
  const session = createWorkspace({ connection: runtime.connection }).openView({ recordedWayBack: places.recorded, reuseHistoryEntry: places.reuse })
  session.workspace.drafts.composing = () => false
  const { stack, dispose } = createRoot((disposeRoot) => {
    const [selected, setSelected] = createSignal(session.sessionId)
    session.onChange(() => { setSelected(session.sessionId) })
    return { dispose: disposeRoot, stack: createScreenStack(() => undefined, { selectedSessionId: selected, selectSession: (id, link) => { void session.select(id, link) }, parentSessionId: () => undefined }, memory.navigation) }
  })
  try {
    await settle()
    // The + of the list, then the list again, then another session's row.
    void session.openNew()
    stack.openChat(session.sessionId)
    await settle()
    stack.back()
    assert.deepEqual([stack.screen(), session.sessionId], ["sessions", "new-1"])
    stack.openChat("other")
    await settle()
    assert.deepEqual(session.workspace.sessions.map(({ id }) => id), ["chat", "other"])
    stack.back()
    assert.equal(stack.screen(), "sessions")
    stack.forward()
    await settle()
    assert.deepEqual([stack.screen(), session.sessionId, session.opening], ["chat", "other", undefined])
  } finally { dispose(); session.workspace.dispose() }
})
