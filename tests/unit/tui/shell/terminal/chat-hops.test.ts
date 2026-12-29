import { describe, expect, it, mock } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import type { FeedProjectChats } from "../../../../../src/protocol/client/session/account-feed-reader.js"
import { createChatHops } from "../../../../../src/tui/shell/terminal/chat-hops.js"
import { createTerminalPlaces } from "../../../../../src/tui/terminal/terminal-places.js"
import { feedChat, feedProject } from "../../../../helpers/feed-projects.js"
import { chat, placed } from "../../../../helpers/terminal-places.js"

const A = "a"
const B = "b"

/** A terminal at the chat `a1` of the project A. Opening a chat brings it to the front. */
async function hops(options: { readonly projects?: readonly FeedProjectChats[] } = {}) {
  const [projects, setProjects] = createSignal(options.projects ?? [feedProject("a", ["a1", "a2", "a3"].map((id) => feedChat(id))), feedProject("b", ["b1", "b2", "b3"].map((id) => feedChat(id)))])
  let clock = 10_000
  const [passing, setPassing] = createSignal(false)
  const showToast = mock((_toast: { message: string }) => {})
  const { places, keys, dispose } = createRoot((disposeRoot) => {
    const terminalPlaces = createTerminalPlaces({ front: placed(chat("a1"), A), tabs: [placed(chat("a1"), A)] })
    const hopKeys = createChatHops({ places: terminalPlaces, chats: { projects, needing: projects }, open: (project, sessionId) => { terminalPlaces.setFront(placed(chat(sessionId), project)) }, showToast, passing, now: () => clock })
    return { places: terminalPlaces, keys: hopKeys, dispose: disposeRoot }
  })
  const settle = async () => { await Promise.resolve() }
  await settle()
  const at = () => { const { target } = places.front(); return target?.kind === "session" ? target.sessionId : undefined }
  return {
    places, keys, setProjects, setPassing, dispose, at, messages: () => showToast.mock.calls.map(([toast]) => toast.message),
    async go(...visits: readonly (readonly [string, string])[]) { for (const [project, id] of visits) { places.setFront(placed(chat(id), project)); await settle() } },
    /** Presses the last-chat key `after` ms after the press before. */
    async last(after = 5000) { clock += after; keys.lastChat(); await settle(); return at() },
    async next() { keys.nextNeedsYou(); await settle(); return at() },
  }
}

describe("the key to the last chat", () => {
  it("goes to the chat before, in any project, and returns with a press after a pause", async () => {
    const t = await hops()
    await t.go([B, "b1"], [A, "a2"])
    expect([await t.last(), await t.last(), await t.last()]).toEqual(["b1", "a2", "b1"])
    expect(t.places.front().project).toBe(B)
    t.dispose()
  })

  it("goes further back with quick presses through five chats, and only the chat where the person stops is a visit", async () => {
    const t = await hops()
    await t.go([A, "a2"], [A, "a3"], [B, "b1"], [B, "b2"], [B, "b3"], [A, "a2"])
    // The visits before a2, newest first: b3, b2, b1, a3, a1.
    expect([await t.last(), await t.last(200), await t.last(200)]).toEqual(["b3", "b2", "b1"])
    // The next walk starts from b1, and the chats passed on the way kept their place.
    expect([await t.last(), await t.last(200), await t.last(200), await t.last(200), await t.last(200), await t.last(200)]).toEqual(["a2", "b3", "b2", "a3", "a1", "a1"])
    t.dispose()
  })

  it("counts no visit to a chat that the person passes, only to the one where the passing ends", async () => {
    const t = await hops()
    t.setPassing(true)
    await t.go([B, "b1"], [A, "a2"], [B, "b2"])
    t.setPassing(false)
    await Promise.resolve()
    expect([await t.last(), await t.last(200)]).toEqual(["a1", "a1"])
    expect(await t.last()).toBe("b2")
    t.dispose()
  })

  it("reaches a chat whose tab was closed, and passes one that was deleted or discarded", async () => {
    const t = await hops()
    await t.go([B, "b1"], [B, "b2"], [A, "a2"])
    t.places.placeOf(B).close("b2")
    t.places.placeOf(B).close("b1")
    await Promise.resolve()
    t.setProjects([feedProject("a", ["a1", "a2"].map((id) => feedChat(id))), feedProject("b", [feedChat("b1")])])
    expect(await t.last()).toBe("b1")
    t.dispose()
  })

  it("keeps five earlier chats however many empty ones were discarded between them", async () => {
    const t = await hops()
    await t.go([A, "a2"], [A, "a3"], [B, "b1"], [B, "b2"], [B, "b3"])
    for (const id of ["new1", "new2", "new3", "new4", "new5", "new6"]) {
      await t.go([B, id], [B, "b3"])
      t.places.placeOf(B).close(id)
    }
    expect([await t.last(), await t.last(200), await t.last(200), await t.last(200), await t.last(200), await t.last(200)]).toEqual(["b2", "b1", "a3", "a2", "a1", "a1"])
    t.dispose()
  })

  it("reaches the chats of a project that joined another one", async () => {
    const t = await hops()
    await t.go([B, "b1"], [B, "b2"], [A, "a2"])
    t.keys.continueAs(B, A)
    t.setProjects([feedProject("a", ["a1", "a2", "b1", "b2"].map((id) => feedChat(id)))])
    expect([await t.last(), await t.last(200)]).toEqual(["b2", "b1"])
    expect(t.places.front().project).toBe(A)
    t.dispose()
  })

  it("says that there is no earlier chat", async () => {
    const t = await hops()
    expect(await t.last()).toBe("a1")
    expect(t.messages()).toEqual(["No earlier session to go back to"])
    t.dispose()
  })
})

describe("the key to the next chat that needs the person", () => {
  // The group holds the newest question first.
  const asking = (id: string, openedAt: number) => feedChat(id, { question: { openedAt } })

  it("goes through the group in its order, starting after the chat in front, and starts again after the last", async () => {
    const t = await hops({ projects: [feedProject("a", [feedChat("a1"), asking("a2", 2)]), feedProject("b", [asking("b1", 3), asking("b2", 1)])] })
    expect([await t.next(), await t.next(), await t.next(), await t.next()]).toEqual(["b1", "a2", "b2", "b1"])
    t.dispose()
  })

  it("goes on from the place of a chat that left the group because the person read it", async () => {
    const t = await hops({ projects: [feedProject("a", [feedChat("a1"), asking("a2", 2)]), feedProject("b", [asking("b1", 3), asking("b2", 1)])] })
    await t.next()
    expect(await t.next()).toBe("a2")
    t.setProjects([feedProject("a", [feedChat("a1"), feedChat("a2")]), feedProject("b", [asking("b1", 3), asking("b2", 1)])])
    expect(await t.next()).toBe("b2")
    t.dispose()
  })

  it("goes from the place of a chat that left into the group as it is now", async () => {
    const stopped = (id: string, stoppedAt: number) => feedChat(id, { stopped: { ending: { kind: "completed" }, firstLine: "Done.", stoppedAt, stopKey: id } })
    const t = await hops({ projects: [feedProject("a", [feedChat("a1"), stopped("a2", 9), stopped("a3", 5)])] })
    expect(await t.next()).toBe("a2")
    // The person read a2. A stop came between it and a3.
    t.setProjects([feedProject("a", [feedChat("a1"), feedChat("a2"), stopped("a3", 5)]), feedProject("b", [stopped("b1", 7)])])
    expect(await t.next()).toBe("b1")
    // After the last one it starts with the newest question, not with one that was a stop before.
    t.setProjects([feedProject("a", [feedChat("a1"), feedChat("a2"), asking("a3", 10)]), feedProject("b", [feedChat("b1"), asking("b2", 20)])])
    expect(await t.next()).toBe("b2")
    t.dispose()
  })

  it.each([10, 1000])("reads none of %d chats that need nobody", async (resting) => {
    let reads = 0
    const quiet = Array.from({ length: resting }, (_, index) => {
      const row = feedChat(`q${index}`)
      return Object.defineProperty(row, "working", { enumerable: true, get: () => { reads += 1; return false } })
    })
    const t = await hops({ projects: [feedProject("a", [feedChat("a1"), ...quiet, asking("a2", 2)])] })
    reads = 0
    expect(await t.next()).toBe("a2")
    expect(reads).toBe(0)
    t.dispose()
  })

  it("says that no other chat needs the person, also when only the one in front does", async () => {
    const t = await hops({ projects: [feedProject("a", [asking("a1", 1)])] })
    expect(await t.next()).toBe("a1")
    expect(t.messages()).toEqual(["No other session needs you"])
    t.dispose()
  })
})
