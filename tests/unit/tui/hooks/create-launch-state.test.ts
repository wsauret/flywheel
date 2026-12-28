import { describe, expect, it } from "bun:test"
import { createRoot, createSignal } from "solid-js"

import type { UnsentChatSubmission } from "../../../../src/protocol/client/chat/chat-submissions.js"
import type { LaunchModalRoute, LaunchProjectPlace } from "../../../../src/infra/update/distribution/launch-state.js"
import { createTerminalPlaces, targetId } from "../../../../src/tui/terminal/terminal-places.js"
import { createDraftCache } from "../../../../src/tui/components/composer/create-draft-cache.js"
import { createLaunchState } from "../../../../src/tui/hooks/create-launch-state.js"
import type { RuntimeHealth } from "../../../../src/protocol/runtime/app-service-types.js"
import type { SessionRoute } from "../../../../src/protocol/client/session/held-session-details.js"
import type { TranscriptLayoutSlot } from "../../../../src/tui/transcript/output-window/output-window-scroll.js"
import { catalogRow } from "../../../helpers/session-catalog.js"
import { chat, opening, PROJECT, placed } from "../../../helpers/terminal-places.js"

/** What a predecessor left: the tabs that the terminal shows from its first
 *  frame, and the place of one project. */
interface Handed {
  readonly tabs: readonly string[]
  readonly place: LaunchProjectPlace
  readonly modal: LaunchModalRoute
}

/** One project's part of a terminal that starts with `given`. `behind` starts
 *  it with a chat of another project in front. */
function fixture(given: Handed | undefined, options: { readonly behind?: boolean } = {}) {
  const events: string[] = []
  const slots = new Map<string, TranscriptLayoutSlot>()
  const disclosed = new Map<string, { [key: string]: boolean }>()
  const handed = given?.place
  const front = handed?.foreground ? chat(handed.foreground) : undefined
  const places = createTerminalPlaces({
    front: options.behind ? placed(chat("elsewhere"), "/scratch/other") : { project: PROJECT, target: front },
    tabs: (given?.tabs ?? []).map((id) => placed(chat(id))),
  })
  const place = places.placeOf(PROJECT)
  const foreground = () => { const target = place.target(); return target?.kind === "session" ? target.sessionId : undefined }
  const setForeground = (id: string) => { place.setTarget(chat(id)) }
  const tabs = () => place.targets().map(targetId)
  const [catalogReady, setCatalogReady] = createSignal(true)
  const [runtimeHealth, setRuntimeHealth] = createSignal<RuntimeHealth>({ kind: "healthy" })
  const draftCache = createDraftCache(handed)
  let unsent: readonly UnsentChatSubmission[] = []
  const laneListeners = new Set<(lane: number) => void>()
  let currentLane = 0
  const deps = {
    project: PROJECT,
    handed,
    modal: given?.modal,
    place,
    dropTab: (sessionId: string) => {
      events.push(`drop ${sessionId}`)
      const wasInFront = foreground() === sessionId
      place.close(sessionId)
      if (wasInFront) place.setTarget(place.targets()[0])
    },
    catalogReady,
    signals: {
      foregroundId: foreground,
      foregroundTarget: place.target,
      setForegroundTarget: place.setTarget,
      runtimeHealth,
      sessionRow: (id: string) => id === "abc123def456" ? catalogRow(id, "Existing") : undefined,
    },
    activateSession: async ({ id }: { id: string }) => {
      events.push(`select ${id}`)
      setForeground(id)
      return { ok: true as const }
    },
    showToast: ({ message }: { message: string }) => { events.push(`toast ${message}`) },
    draftCache,
    outbox: { unsent: () => unsent },
    composer: () => ({ persistDraft: () => { events.push("persist draft"); draftCache.set("b", { text: "typed", pastes: [], attachments: [] }) } }),
    transcripts: {
      visibleRange: () => undefined,
      disclosures: (sessionId: string) => disclosed.get(sessionId) ?? {},
      setDisclosure: (sessionId: string, key: string, expanded: boolean) => { disclosed.set(sessionId, { ...disclosed.get(sessionId), [key]: expanded }) },
    },
    layout: (sessionId: string) => {
      const slot = slots.get(sessionId) ?? {}
      slots.set(sessionId, slot)
      return slot
    },
    // The child belongs to a chat that is not in front, as a forked chat's cards show.
    resolveSessionRoute: async (sessionId: string): Promise<SessionRoute> => sessionId === "child"
      ? { root: catalogRow("source", "source"), children: [{ id: "outer", kind: "subagent" }, { id: "child", kind: "subagent" }] }
      : { root: catalogRow(sessionId, sessionId), children: [] },
    openChild: async ({ id }: { readonly id: string }) => { events.push(`open child ${id}`) },
    restoreModule: async () => true,
    reopen: {
      sessions: () => { events.push("reopen sessions") },
      theme: () => { events.push("reopen theme") },
    },
    startChat: async () => {
      events.push("start chat")
      setForeground("new")
      return true
    },
    // Like the connection, a new listener hears the lane already open at once.
    lanes: { onLane: (listener: (lane: number) => void) => {
      laneListeners.add(listener)
      if (currentLane !== 0) listener(currentLane)
      return () => { laneListeners.delete(listener) }
    } },
  }
  const openLane = (lane: number): void => {
    currentLane = lane
    for (const listener of laneListeners) listener(lane)
  }
  return { deps, events, slots, disclosed, places, tabs, setForeground, setCatalogReady, setRuntimeHealth, openLane, laneListeners, setUnsent: (next: readonly UnsentChatSubmission[]) => { unsent = next } }
}

const HANDED: Handed = {
  tabs: ["a", "b"],
  place: {
    project: PROJECT,
    foreground: "b",
    scroll: { a: { tail: true }, b: { blockIndex: 4, rowOffsetWithinBlock: 2 } },
    disclosure: { b: { "tool:t1": true } },
    drafts: { a: { text: "draft a", pastes: [], attachments: [], caret: 3 } },
    questionDrafts: {},
  },
  modal: { kind: "child", sessionId: "child" },
}

describe("a project's place", () => {
  it("holds early input for the requested chat and selects it from the first complete catalog only", async () => {
    await createRoot(async (dispose) => {
      const { deps, events, setCatalogReady } = fixture(undefined)
      setCatalogReady(false)
      const restoring = createLaunchState(deps).restore("abc123def456")
      await Promise.resolve()
      expect(deps.signals.foregroundTarget()).toEqual(opening("abc123def456"))
      expect(events).toEqual([])
      setCatalogReady(true)
      await restoring
      setCatalogReady(false)
      setCatalogReady(true)
      await Promise.resolve()
      expect(events).toEqual(["select abc123def456"])
      dispose()
    })
  })

  it("rejects an id outside the chat catalog without opening any tab or creating a chat", async () => {
    await createRoot(async (dispose) => {
      const { deps, events } = fixture(undefined)
      await expect(createLaunchState(deps).restore("000000000000")).rejects.toThrow("Session 000000000000 not found in this project")
      expect(events).toEqual([])
      dispose()
    })
  })

  it("shows the handed tabs and seeds local state at once, and opens the child over the chat in front once the first catalog arrives", async () => {
    await createRoot(async (dispose) => {
      const { deps, events, tabs, setCatalogReady, slots, disclosed } = fixture(HANDED)
      setCatalogReady(false)
      const place = createLaunchState(deps)

      expect(tabs()).toEqual(["a", "b"])
      expect(disclosed.get("b")).toEqual({ "tool:t1": true })
      expect(slots.get("b")?.restoreAnchor).toEqual({ blockIndex: 4, rowOffsetWithinBlock: 2 })
      // Following the live end is what a fresh transcript does already.
      expect(slots.get("a")?.restoreAnchor).toBeUndefined()
      expect(deps.draftCache.get("a")).toEqual({ text: "draft a", pastes: [], attachments: [], caret: 3 })

      const restoring = place.restore()
      await Promise.resolve()
      expect(events).toEqual([])
      setCatalogReady(true)
      await restoring
      expect(tabs()).toEqual(["a", "b"])
      expect(deps.signals.foregroundId()).toBe("b")
      expect(events).toEqual(["open child outer", "open child child"])
      setCatalogReady(false)
      setCatalogReady(true)
      await Promise.resolve()
      expect(events).toHaveLength(2)
      dispose()
    })
  })

  it.each([PROJECT, "/scratch/other"])("opens no further saved view once the person went to another chat, in %s", async (project) => {
    await createRoot(async (dispose) => {
      const { deps, events, places } = fixture(HANDED)
      await createLaunchState({ ...deps, openChild: async ({ id }) => { events.push(`open child ${id}`); places.setFront(placed(chat("a"), project)) } }).restore()
      expect(events).toEqual(["open child outer"])
      dispose()
    })
  })

  it("drops a saved tab whose lookup fails and keeps the rest", async () => {
    await createRoot(async (dispose) => {
      const { deps, events, tabs } = fixture({ ...HANDED, tabs: ["a", "lost", "b"], modal: { kind: "none" } })
      await createLaunchState({
        ...deps,
        resolveSessionRoute: async (id) => {
          if (id === "lost") throw new Error("detail read timed out")
          return { root: catalogRow(id, id), children: [] }
        },
      }).restore()
      expect(events).toEqual(["drop lost"])
      expect(tabs()).toEqual(["a", "b"])
      expect(deps.signals.foregroundId()).toBe("b")
      dispose()
    })
  })

  it("goes to a neighbour, or to a new chat without one, and reports the failure when the chat that was in front cannot be read", async () => {
    await createRoot(async (dispose) => {
      const failing = async (id: string) => {
        if (id === "b") throw new Error("detail read timed out")
        return { root: catalogRow(id, id), children: [] }
      }
      const withNeighbour = fixture(HANDED)
      await createLaunchState({ ...withNeighbour.deps, resolveSessionRoute: failing }).restore()
      expect(withNeighbour.events).toEqual(["toast detail read timed out", "drop b"])
      expect(withNeighbour.deps.signals.foregroundId()).toBe("a")

      const alone = fixture({ ...HANDED, tabs: ["b"] })
      await createLaunchState({ ...alone.deps, resolveSessionRoute: failing }).restore()
      expect(alone.events).toEqual(["toast detail read timed out", "drop b", "start chat"])
      dispose()
    })
  })

  it("restores the chat in front and says so when the child over it is gone", async () => {
    await createRoot(async (dispose) => {
      const { deps, events } = fixture(HANDED)
      const restoring = createLaunchState({ ...deps, resolveSessionRoute: async (id) => id === "child" ? undefined : deps.resolveSessionRoute(id) }).restore()
      await expect(restoring).rejects.toThrow("Session child no longer exists")
      expect(events).toEqual([])
      expect(deps.signals.foregroundId()).toBe("b")
      dispose()
    })
  })

  it("restores a module's route over the chat in front, through its registered reader rather than a session alias", async () => {
    await createRoot(async (dispose) => {
      const opened: string[] = []
      const modal: LaunchModalRoute = { kind: "module", moduleId: "workflows", route: { workflowId: "workflow", agentNodeId: "lanes:1:probe", follow: true } }
      const { deps, events } = fixture({ ...HANDED, modal })
      await createLaunchState({ ...deps, restoreModule: async (route) => { opened.push(JSON.stringify(route)); return true } }).restore()
      expect(opened).toEqual([JSON.stringify(modal)])
      expect(events).toEqual([])
      expect(deps.signals.foregroundId()).toBe("b")
      dispose()
    })
  })

  it("says that a chat is gone, and leaves the modal over it closed", async () => {
    await createRoot(async (dispose) => {
      const { deps, events } = fixture(HANDED)
      await createLaunchState({ ...deps, resolveSessionRoute: async (id) => id === "b" ? undefined : { root: catalogRow(id, id), children: [] } }).restore()
      expect(events).toEqual(["toast Session b no longer exists", "drop b"])
      dispose()
    })
  })

  it("keeps a move that the person made while the project loaded", async () => {
    await createRoot(async (dispose) => {
      const { deps, events, setCatalogReady, setForeground } = fixture(HANDED)
      setCatalogReady(false)
      const restoring = createLaunchState(deps).restore()
      setForeground("a")
      setCatalogReady(true)
      await restoring
      expect(deps.signals.foregroundId()).toBe("a")
      expect(events).toEqual([])
      dispose()
    })
  })

  it("behind another project, settles its tabs, takes no front, and opens no first chat", async () => {
    await createRoot(async (dispose) => {
      const { deps, events, places, tabs } = fixture({ ...HANDED, tabs: ["a", "lost"], place: { ...HANDED.place, foreground: null }, modal: { kind: "none" } }, { behind: true })
      const elsewhere = places.front()
      await createLaunchState({ ...deps, resolveSessionRoute: async (id) => id === "lost" ? undefined : { root: catalogRow(id, id), children: [] } }).restore()
      expect(events).toEqual(["drop lost"])
      expect(tabs()).toEqual(["a"])
      expect(places.front()).toEqual(elsewhere)
      dispose()
    })
  })

  it("opens a named chat at once with its known title", async () => {
    await createRoot(async (dispose) => {
      const { deps, events, places, setCatalogReady } = fixture(undefined, { behind: true })
      setCatalogReady(false)
      const opened = createLaunchState(deps).openNamed("named", "Named")
      expect(places.front()).toEqual(placed(chat("named")))
      expect(places.tabs()).toContainEqual({ ...placed(chat("named")), title: "Named" })
      expect(events).toEqual([])
      setCatalogReady(true)
      await opened
      expect(events).toEqual([])
      dispose()
    })
  })

  it("opens a new chat when it was handed nothing", async () => {
    await createRoot(async (dispose) => {
      const { deps, events, setCatalogReady } = fixture(undefined)
      setCatalogReady(false)
      await createLaunchState(deps).restore()
      expect(events).toEqual(["start chat"])
      dispose()
    })
  })

  it("opens its first chat again when the next lane opens after the first attempt failed", async () => {
    // The runtime start failed, so the first chat failed with it; the
    // connection then attached on its own, and the terminal must not stay on
    // its load screen with nothing left to wait for.
    await createRoot(async (dispose) => {
      const { deps, events, openLane, laneListeners, setForeground } = fixture(undefined)
      let attempts = 0
      const restoring = createLaunchState({
        ...deps,
        startChat: async () => {
          attempts += 1
          events.push(`start chat ${attempts}`)
          if (attempts === 1) return false
          setForeground("new")
          return true
        },
      }).restore()
      for (let turn = 0; turn < 20 && laneListeners.size === 0; turn++) await Promise.resolve()
      expect(events).toEqual(["start chat 1"])
      expect(laneListeners.size).toBe(1)
      openLane(1)
      await restoring
      expect(events).toEqual(["start chat 1", "start chat 2"])
      expect(laneListeners.size).toBe(0)
      dispose()
    })
  })

  it("opens one chat with the next lane for a project in front that has none, and none for a project behind", async () => {
    await createRoot(async (dispose) => {
      const { deps, events, openLane, laneListeners } = fixture(undefined)
      const place = createLaunchState(deps)
      const opened = Promise.all([place.openOnNextLane(), place.openOnNextLane()])
      expect(events).toEqual([])
      openLane(1)
      await opened
      expect(events).toEqual(["start chat"])
      expect(laneListeners.size).toBe(0)

      const behind = fixture(undefined, { behind: true })
      await createLaunchState(behind.deps).openOnNextLane()
      expect([behind.events, behind.laneListeners.size]).toEqual([[], 0])
      dispose()
    })
  })

  it("settles an open of a chat that the catalog does not name yet, whatever becomes of its project", async () => {
    await createRoot(async (dispose) => {
      const open = async (then: (t: ReturnType<typeof fixture>) => void, routes = true) => {
        const t = fixture(undefined)
        t.setCatalogReady(false)
        const outcome = createLaunchState({ ...t.deps, ...(routes ? {} : { resolveSessionRoute: async () => undefined }) }).openNamed("a", "A chat").then(() => "opened", (error: Error) => error.message)
        expect(t.deps.signals.foregroundTarget()).toEqual(chat("a"))
        then(t)
        return [await outcome, t.events]
      }
      expect(await open((t) => { t.setCatalogReady(true) })).toEqual(["opened", []])
      expect(await open((t) => { t.setCatalogReady(true) }, false)).toEqual(["Session a no longer exists", []])
      expect(await open((t) => { t.setRuntimeHealth({ kind: "faulted", since: 0, cause: "the disk sleeps" }) })).toEqual(["the disk sleeps", []])
      // The view of the project asks the person whether the other Flywheel ended, so it stays.
      expect(await open((t) => { t.setRuntimeHealth({ kind: "faulted", since: 0, cause: "open elsewhere", refusal: { kind: "open-on-another-system", since: 1, running: false } }) })).toEqual(["opened", []])
      expect(await open((t) => { t.places.setFront(placed(chat("elsewhere"), "/scratch/other")) })).toEqual(["opened", []])
      dispose()
    })
  })

  it("does not retry a failed first chat on the lane it failed on", async () => {
    await createRoot(async (dispose) => {
      const { deps, events, openLane, laneListeners, setForeground } = fixture(undefined)
      openLane(1)
      let attempts = 0
      const restoring = createLaunchState({
        ...deps,
        startChat: async () => {
          attempts += 1
          events.push(`start chat ${attempts}`)
          if (attempts === 1) return false
          setForeground("new")
          return true
        },
      }).restore()
      for (let turn = 0; turn < 20 && laneListeners.size === 0; turn++) await Promise.resolve()
      expect(events).toEqual(["start chat 1"])
      expect(laneListeners.size).toBe(1)
      openLane(2)
      await restoring
      expect(events).toEqual(["start chat 1", "start chat 2"])
      dispose()
    })
  })

  it("stops waiting for a lane to reopen its first chat when its shell closes", async () => {
    let dispose!: () => void
    let listeners!: Set<(lane: number) => void>
    let events!: string[]
    const restoring = createRoot((stop) => {
      dispose = stop
      const setup = fixture(undefined)
      listeners = setup.laneListeners
      events = setup.events
      return createLaunchState({ ...setup.deps, startChat: async () => { events.push("start chat"); return false } }).restore()
    })
    for (let turn = 0; turn < 20 && listeners.size === 0; turn++) await Promise.resolve()
    expect(listeners.size).toBe(1)
    dispose()
    await restoring
    expect(events).toEqual(["start chat"])
    expect(listeners.size).toBe(0)
  })

  it("opens a new chat before catalog readiness when handed no session ids", async () => {
    await createRoot(async (dispose) => {
      const handed: Handed = { tabs: [], place: { ...HANDED.place, foreground: null }, modal: { kind: "none" } }
      const { deps, events, setCatalogReady } = fixture(handed)
      setCatalogReady(false)
      await createLaunchState(deps).restore()
      expect(events).toEqual(["start chat"])
      dispose()
    })
  })

  it("waits for catalog readiness when handed tabs need lookup without a foreground", async () => {
    await createRoot(async (dispose) => {
      const handed: Handed = { tabs: ["a"], place: { ...HANDED.place, foreground: null }, modal: { kind: "none" } }
      const { deps, events, setCatalogReady } = fixture(handed)
      setCatalogReady(false)
      const restoring = createLaunchState(deps).restore()
      await Promise.resolve()
      expect(events).toEqual([])
      setCatalogReady(true)
      await restoring
      expect(events).toEqual(["start chat"])
      dispose()
    })
  })

  for (const becomesReady of [false, true]) {
    it(`cancels a waiting restore when its shell closes${becomesReady ? " as the snapshot arrives" : ""}`, async () => {
      let dispose!: () => void
      let setReady!: (ready: boolean) => boolean
      let events!: string[]
      const restoring = createRoot((stop) => {
        dispose = stop
        const setup = fixture(HANDED)
        events = setup.events
        setReady = setup.setCatalogReady
        setReady(false)
        return createLaunchState(setup.deps).restore()
      })
      if (becomesReady) setReady(true)
      dispose()
      await restoring
      expect(events).toEqual([])
    })
  }

  it("reopens nothing more when its shell closes while the child opens", async () => {
    await createRoot(async (dispose) => {
      const { deps, events } = fixture(HANDED)
      await createLaunchState({ ...deps, openChild: async ({ id }) => { events.push(`open child ${id}`); dispose() } }).restore()
      expect(events).toEqual(["open child outer"])
    })
  })

  it("states the place for a successor, after the composer writes its live buffer", () => {
    createRoot((dispose) => {
      const { deps, events, places, setUnsent, disclosed } = fixture(HANDED)
      const place = createLaunchState(deps)
      setUnsent([{ sessionId: "b", id: "submission-1", input: { text: "lost words", submissionIds: ["submission-1"] }, timestamp: 9 }])
      places.placeOf(PROJECT).open(opening("pending-1"))
      disclosed.set("a", { "tool:t9": false, "tool:t8#diff:id:file-0": true, "tool:t8#diff:path:src/a.ts": true })
      const kept: LaunchProjectPlace = {
        project: PROJECT,
        foreground: "b",
        // Session b has not been shown, so the place it was handed goes on.
        scroll: { b: { blockIndex: 4, rowOffsetWithinBlock: 2 } },
        disclosure: { a: { "tool:t9": false, "tool:t8#diff:path:src/a.ts": true }, b: { "tool:t1": true } },
        drafts: { a: { text: "draft a", pastes: [], attachments: [], caret: 3 } },
        questionDrafts: {},
        outbox: [{ sessionId: "b", id: "submission-1", input: { text: "lost words", submissionIds: ["submission-1"] }, timestamp: 9 }],
      }

      // A view that failed has no composer left to ask.
      expect(place.kept()).toEqual(kept)
      expect(events).toEqual([])
      expect(place.capture()).toEqual({ ...kept, drafts: { ...kept.drafts, b: { text: "typed", pastes: [], attachments: [], caret: 5 } } })
      expect(events).toEqual(["persist draft"])

      places.setFront(placed(chat("elsewhere"), "/scratch/other"))
      expect(place.kept().foreground).toBeNull()
      dispose()
    })
  })
})
