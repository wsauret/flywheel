import { describe, expect, it } from "bun:test"
import { createRoot } from "solid-js"

import { RuntimeLaneLost } from "../../../../../src/protocol/client/runtime/connection-failures.js"
import { RuntimeProtocolError } from "../../../../../src/protocol/rpc/runtime-protocol-schemas.js"
import { AccountAttachFailedError } from "../../../../../src/protocol/runtime/app-service-types.js"
import { createListConnections } from "../../../../../src/tui/shell/terminal/list-connections.js"
import type { ProjectConnection } from "../../../../../src/tui/shell/terminal/terminal-projects.js"
import { fakeLanes } from "../../../../helpers/fake-lanes.js"
import { runtimeDispatch, runtimeQuery } from "../../../../helpers/runtime-dispatch.js"
import { connectionAt } from "../../../../helpers/directories.js"
import { feedProject } from "../../../../helpers/feed-projects.js"
import type { ProjectLook } from "../../../../../src/tui/shell/terminal/terminal-chats.js"

const RENAME = { type: "session.rename", sessionId: "chat", title: "New name" } as const
const TAIL = { type: "outputRange", sessionId: "chat", request: { anchor: { kind: "tail" }, maxBlocks: 1, maxBytes: 1 } } as const
const RANGE = {
  kind: "ok", consistencyToken: "v1", anchor: TAIL.request.anchor, blocks: [], streamingToolText: {}, streamingOutputChars: 0,
  window: { totalBlocks: 0, hydratedBlockCount: 0, startBlockIndex: null, endBlockIndex: null, hasBefore: false, hasAfter: false, contentBytes: 0 },
} as const
const turn = async (): Promise<void> => { for (let step = 0; step < 5; step++) await Promise.resolve() }

/** The list's connections over projects that hold each call until the test answers it. A connected project is attended, as the service states it. */
function setup(windows: readonly string[] = []) {
  const connected: string[] = []
  const released: string[] = []
  const listening = new Set<string>()
  const answers: Array<{ readonly project: string; readonly resolve: () => void; readonly reject: (cause: Error) => void }> = []
  function connection(id: string): ProjectConnection {
    return {
      ...connectionAt(`/work/${id}`), id, attachedIdentity: Promise.resolve(undefined),
      attach: { kind: "local", lane: "installed", restart: async () => { throw new Error("no restart in this test") }, confirmEnded: async () => { throw new Error("no person's word in this test") } },
      appService: {
        ...fakeLanes().client,
        query: () => { throw new Error("no query in this test") },
        dispatch: runtimeDispatch({ "session.rename": () => new Promise((resolve, reject) => { answers.push({ project: id, resolve: () => { resolve({ ok: true }) }, reject }) }) }),
        subscribe: () => { listening.add(id); return () => { listening.delete(id) } },
        close: async () => {},
      },
      release: async () => { released.push(id) },
    }
  }
  const looked: string[] = []
  const ended: string[] = []
  let closed = false
  let closings = 0
  /** A look answers while the project is open, as the service admits it, and never again once its project closed. */
  function look(id: string): ProjectLook {
    const openedAt = closings
    return {
      query: runtimeQuery({ outputRange: async ({ sessionId }) => {
        if (closed || closings !== openedAt) throw new RuntimeLaneLost(new AccountAttachFailedError("The project is not open"))
        if (sessionId === "damaged") throw new RuntimeProtocolError({ kind: "internal", message: "no tree" })
        return RANGE
      } }),
      release: async () => { ended.push(id) },
    }
  }
  const held = connection("held")
  return createRoot((dispose) => {
    const connections = createListConnections({
      find: (id) => id === "held" ? held : undefined,
      look: ({ id, root }) => { looked.push(`${id} at ${root}`); return look(id) },
      connect: (id) => { connected.push(id); return connection(id) },
      attended: (id) => windows.includes(id) || connected.includes(id),
    })
    return { connections, connected, released, listening, answers, held, looked, ended, close: () => { closed = true; closings += 1 }, reopen: () => { closed = false }, dispose }
  })
}

describe("the connections of the Sessions list", () => {
  it("uses the terminal's connection where there is one, else makes one for the project on first use and ends it with the list", async () => {
    const t = setup()
    t.connections.keep()
    void t.connections.client("held").dispatch(RENAME)
    expect([t.connected, t.connections.holdsAlone("held")]).toEqual([[], false])

    void t.connections.client("b").dispatch(RENAME)
    void t.connections.client("b").dispatch(RENAME)
    expect(t.connected).toEqual(["b"])
    expect(t.connections.holdsAlone("b")).toBe(true)
    // A lane opens only while someone listens.
    expect([...t.listening]).toEqual(["b"])
    for (const { resolve } of t.answers) resolve()
    await turn()
    expect(t.released).toEqual([])

    t.connections.release()
    expect(t.released).toEqual(["b"])
    expect([t.connections.holdsAlone("b"), t.listening.size]).toEqual([false, 0])
    // The next open of the list connects again.
    t.connections.keep()
    void t.connections.client("b").dispatch(RENAME)
    expect(t.connected).toEqual(["b", "b"])
    t.dispose()
  })

  it("previews through a look, which connects no project, and falls back to the feed once the project closed", async () => {
    const t = setup()
    t.connections.keep()
    const project = feedProject("b", [], { state: { kind: "open" } })
    expect(t.connections.look(feedProject("b", []))).toBeUndefined()
    // The terminal's own connection serves its projects.
    expect(t.connections.look({ id: "held", root: "/work/held", state: { kind: "open" } })?.()).toBe(t.held.appService)
    const reader = t.connections.look(project)?.()
    const lanes: number[] = []
    reader?.onLane((lane) => { lanes.push(lane) })
    expect([lanes.length, await reader?.query(TAIL)]).toEqual([1, RANGE])
    await t.connections.look(project)?.().query(TAIL)
    expect([t.looked, t.connected, t.listening.size, t.connections.holdsAlone("b")]).toEqual([["b at /work/b"], [], 0, false])

    t.close()
    await expect(reader?.query(TAIL)).rejects.toThrow("The project is not open")
    expect([t.connections.look(project), t.ended]).toEqual([undefined, ["b"]])
    // The next state that the feed reports gets a new look.
    t.reopen()
    expect(await t.connections.look({ ...project, state: { kind: "open" } })?.().query(TAIL)).toEqual(RANGE)
    t.dispose()
  })

  it("leaves a project that another Flywheel has to the feed, also where the terminal has a connection that waits for it", () => {
    const t = setup()
    expect(t.connections.look(feedProject("held", [], { state: { kind: "held", by: "installed" } }))).toBeUndefined()
    expect(t.connections.look(feedProject("held", [], { state: { kind: "asleep" } }))).toBeDefined()
    t.dispose()
  })

  it("keeps its look at an open project that cannot read one chat", async () => {
    const t = setup()
    t.connections.keep()
    const project = feedProject("b", [], { state: { kind: "open" } })
    await expect(t.connections.look(project)?.().query({ ...TAIL, sessionId: "damaged" })).rejects.toThrow("no tree")
    expect(await t.connections.look(project)?.().query(TAIL)).toEqual(RANGE)
    expect([t.looked, t.ended]).toEqual([["b at /work/b"], []])
    t.dispose()
  })

  it("reads a project that closed and opened again under the open list, whose earlier look ended with the close", async () => {
    const t = setup()
    t.connections.keep()
    const project = feedProject("b", [], { state: { kind: "open" } })
    await t.connections.look(project)?.().query(TAIL)
    t.close()
    t.reopen()
    const reopened = { ...project, state: { kind: "open" } } as const
    expect(await t.connections.look(reopened)?.().query(TAIL)).toEqual(RANGE)
    t.dispose()
    expect(t.ended).toEqual(["b", "b"])
  })

  it("looks at a project where its folder is now, once the feed names its new path", async () => {
    const t = setup()
    t.connections.keep()
    const project = feedProject("b", [], { state: { kind: "open" } })
    await t.connections.look(project)?.().query(TAIL)
    const renamed = { ...project, root: "/work/renamed", state: { kind: "open" } } as const
    expect(await t.connections.look(renamed)?.().query(TAIL)).toEqual(RANGE)
    expect(t.looked).toEqual(["b at /work/b", "b at /work/renamed"])
    t.dispose()
  })

  it("remembers for each project whether another window had it when the list connected", () => {
    const t = setup(["b"])
    t.connections.keep()
    for (const id of ["b", "c"]) void t.connections.client(id).dispatch(RENAME)
    expect([t.connections.holdsAlone("b"), t.connections.holdsAlone("c"), t.connections.holdsAlone("d")]).toEqual([false, true, false])
    t.dispose()
  })

  it("lets a call in flight finish after the list closed, also one that fails, and ends the connection once", async () => {
    const t = setup()
    t.connections.keep()
    const client = t.connections.client("b")
    const first = client.dispatch(RENAME)
    const second = client.dispatch(RENAME)
    t.connections.release()
    t.answers[0]?.resolve()
    expect(await first).toEqual({ ok: true })
    await turn()
    expect(t.released).toEqual([])
    t.answers[1]?.reject(new Error("the project could not open"))
    await expect(second).rejects.toThrow("the project could not open")
    await turn()
    expect(t.released).toEqual(["b"])
    t.dispose()
    expect(t.released).toEqual(["b"])
  })

  it("keeps a connection with a call in flight when the list opens again before its answer", async () => {
    const t = setup()
    t.connections.keep()
    void t.connections.client("b").dispatch(RENAME)
    t.connections.release()
    t.connections.keep()
    t.answers[0]?.resolve()
    await turn()
    expect(t.released).toEqual([])
    expect(t.connections.holdsAlone("b")).toBe(true)
    t.dispose()
    expect(t.released).toEqual(["b"])
  })
})
