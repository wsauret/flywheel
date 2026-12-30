import assert from "node:assert/strict"
import { test } from "node:test"
import { createRoot, createSignal } from "solid-js"

import { createScreenStack, releaseScreenEntry, scopeScreenHistory } from "../screen-stack.js"
import { sessionOf } from "../../../client/session/navigation/history-place.js"
import { memoryNavigation } from "../../../test-support/browser-history-fixture.js"
import { NO_READING } from "../../../modules/workflows/inspection.js"
import { createWorkflowNavigation } from "../../../modules/workflows/navigation.js"

test("a jump to a foreign workflow level never reaches the workflow listener or adds a second list", () => {
  const memory = memoryNavigation({ deferred: true })
  const events = new EventTarget()
  memory.navigation.addPopStateListener(({ state }) => events.dispatchEvent(Object.assign(new Event("popstate"), { state })))
  let scope = "first"
  const navigation = memory.navigation
  releaseScreenEntry(navigation, scope)
  scopeScreenHistory({
    get state() { return navigation.state },
    replaceState: navigation.replaceState,
    go: navigation.go,
    addPopStateListener: listener => events.addEventListener("popstate", event => {
      assert.ok("state" in event)
      listener(event)
    }),
  }, () => scope)
  const first = createRoot(dispose => {
    const stack = createScreenStack(() => undefined, undefined, navigation)
    const agents = createWorkflowNavigation({
      reading: () => NO_READING,
      selected: () => "chat", select: () => {},
    }, navigation)
    stack.openChat("chat")
    agents.openCard("run", "chat")
    stack.showSessions()
    memory.settle()
    return dispose
  })
  first()
  const received: string[] = []
  events.addEventListener("popstate", event => {
    assert.ok("state" in event)
    const id = sessionOf(event.state)
    if (id) received.push(id)
  })
  navigation.go(2)
  memory.settle()
  assert.deepEqual(received, ["chat"])
  navigation.go(-2)
  memory.settle()
  scope = "second"
  releaseScreenEntry(navigation, scope)
  for (let jump = 0; jump < 2; jump++) {
    navigation.go(2)
    memory.settle()
    assert.deepEqual(received, ["chat"])
    assert.equal(memory.below(), 0)
  }
})

test("the stack reports the chat on screen at once, and a page that opens on that report shows the chat over the list", () => {
  const memory = memoryNavigation()
  const reports: (string | undefined)[] = []
  const mounted = createRoot((dispose) => {
    const [selected, select] = createSignal<string>()
    return {
      dispose, select,
      stack: createScreenStack(() => undefined, {
        // The app was relaunched, so the page has no history entry of its own.
        addressed: "kept", selectedSessionId: selected, selectSession: select, parentSessionId: () => undefined,
        shown: (sessionId) => { reports.push(sessionId) },
      }, memory.navigation),
    }
  })
  const reported = () => reports.at(-1)
  try {
    assert.equal(mounted.stack.screen(), "chat")
    assert.equal(reported(), "kept", "a page that ends before the runtime answers keeps the chat it opened on")
    mounted.select("kept")
    assert.equal(reported(), "kept")
    mounted.stack.openChat("next")
    assert.equal(reported(), "next")
    mounted.stack.back()
    assert.equal(mounted.stack.screen(), "sessions")
    assert.equal(reported(), undefined, "the list is on screen, whatever chat is selected behind it")
    mounted.stack.forward()
    assert.equal(reported(), "next")
    mounted.stack.openChat()
    mounted.select(undefined)
    assert.equal(reported(), undefined, "a chat that does not exist yet is nothing to return to")
  } finally { mounted.dispose() }
})

test("a painted frame that shows the same chat reports nothing", () => {
  const reports: (string | undefined)[] = []
  const mounted = createRoot((dispose) => {
    const [frame, paint] = createSignal<{ readonly sessionId: string | undefined }>({ sessionId: undefined })
    return {
      dispose, paint,
      stack: createScreenStack(() => undefined, {
        addressed: "kept", selectedSessionId: () => frame().sessionId, selectSession: () => {}, parentSessionId: () => undefined,
        shown: (sessionId) => { reports.push(sessionId) },
      }, memoryNavigation().navigation),
    }
  })
  try {
    for (const sessionId of [undefined, undefined, "kept", "kept", "kept"]) mounted.paint({ sessionId })
    assert.deepEqual(reports, ["kept"])
    mounted.paint({ sessionId: "next" })
    mounted.paint({ sessionId: "next" })
    assert.deepEqual(reports, ["kept", "next"])
  } finally { mounted.dispose() }
})
