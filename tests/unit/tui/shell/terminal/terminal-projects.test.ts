import { afterEach, describe, expect, it, spyOn } from "bun:test"
import { createRoot, createSignal } from "solid-js"

import { Log } from "../../../../../src/infra/diagnostics/log.js"
import type { LaunchProjectPlace, LaunchState } from "../../../../../src/infra/update/distribution/launch-state.js"
import type { AttachedRuntimeClient } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeConfigView } from "../../../../../src/protocol/settings/runtime-config-protocol-types.js"
import type { TabInfo } from "../../../../../src/tui/hooks/create-tabs.js"
import { createTerminalProjects, type ProjectConnection, type ProjectView, type TerminalProject } from "../../../../../src/tui/shell/terminal/terminal-projects.js"
import { createSignals } from "../../hooks/_session-modal-fixtures.js"
import { configValues } from "../../modals/settings/_settings-modal-fixtures.js"
import { fakeLanes } from "../../../../helpers/fake-lanes.js"
import { runtimeDispatch, runtimeQuery } from "../../../../helpers/runtime-dispatch.js"
import { chat, placed } from "../../../../helpers/terminal-places.js"
import { connectionAt } from "../../../../helpers/directories.js"

const ALPHA = "alpha-1a2b3c4d"
const BETA = "beta-1a2b3c4d"
const GAMMA = "gamma-1a2b3c4d"

const disposers: Array<() => void> = []
afterEach(() => { for (const dispose of disposers.splice(0)) dispose() })

/** Lets every answer settle, and then an idle project leave. */
const turn = async (): Promise<void> => { for (let step = 0; step < 2; step++) await new Promise<void>((resolve) => { setImmediate(resolve) }) }
const placeOf = (project: string, foreground: string | null = null): LaunchProjectPlace => ({ project, foreground, scroll: {}, disclosure: {}, drafts: {}, questionDrafts: {} })

/** The projects of one terminal over connections that answer what a test scripts. */
function terminal(options: { readonly handed?: LaunchState; readonly remote?: boolean; readonly configs?: { readonly [root: string]: RuntimeConfigView } } = {}) {
  const connected: string[] = []
  const released: string[] = []
  const answers = new Map<string, () => void>()
  const restores: string[] = []
  function connect(id: string, restore = false): ProjectConnection {
    if (restore) restores.push(id)
    connected.push(id)
    const held = <Result>(kind: string, result: Result) => () => new Promise<Result>((resolve) => { answers.set(`${id} ${kind}`, () => { resolve(result) }) })
    const appService: AttachedRuntimeClient = {
      query: runtimeQuery({ configSnapshot: () => {
        const config = options.configs?.[id]
        return config === undefined ? new Promise<never>(() => {}) : { config, snapshotPosition: 0 }
      } }),
      dispatch: runtimeDispatch({
        "session.close": held("session.close", { ok: true as const }),
        "chat.presence": held("chat.presence", { ok: true as const }),
        "background.warm": held("background.warm", undefined),
      }),
      subscribe: () => () => {},
      close: async () => {},
      ...fakeLanes().client,
    }
    return { ...connectionAt(`/scratch/${id.slice(0, id.lastIndexOf("-"))}`), id, appService, attach: { kind: "local", lane: "installed", restart: async () => { throw new Error("no restart in this test") }, confirmEnded: async () => { throw new Error("no person's word in this test") } }, attachedIdentity: Promise.resolve(undefined), release: async () => { released.push(id) } }
  }
  const projects = createRoot((dispose) => {
    disposers.push(dispose)
    return createTerminalProjects({ first: connect(ALPHA), connect: options.remote ? undefined : connect, handed: options.handed })
  })
  return { ...projects, connected, restores, released, answer: (root: string, kind: string) => { answers.get(`${root} ${kind}`)?.() } }
}

/** A mounted view that names the chats in `titles`, or shows `rows`, and what it changes later. */
function mountView(project: TerminalProject, titles: { readonly [id: string]: string }, rows?: () => readonly TabInfo[]) {
  const [ready, setReady] = createSignal(false)
  const [unsettled, setUnsettled] = createSignal(false)
  const refuse = (): never => { throw new Error("not used by this test") }
  const view: ProjectView = {
    signals: { ...createSignals(), catalogReady: ready }, desktopOnly: () => false,
    tabs: rows ?? (() => ready() ? project.place.targets().flatMap((target): readonly TabInfo[] => {
      const title = target.kind === "session" ? titles[target.sessionId] : undefined
      return target.kind === "session" && title !== undefined ? [{ kind: "session", id: target.sessionId, title, isForeground: false, isBusy: false }] : []
    }) : []),
    unsettled, tabsColumns: () => 80, Readings: () => null, Overlays: () => null,
    keys: { signals: { interruptible: () => false, pendingQuestion: () => undefined }, chat: { interruptChat: refuse }, openSessionsModal: refuse, openCommandPalette: refuse, sessionControls: { offered: refuse, resume: refuse }, faultAction: refuse, promptPopup: { input: refuse }, messageBoxEmpty: refuse, findBar: { open: refuse, input: refuse }, dispatchOutputCommand: refuse, dismissInset: refuse },
    pasteIntoFind: refuse, blurFind: refuse, startChat: refuse, openNew: refuse, startNewChat: refuse, openChat: refuse, openById: refuse, followLink: refuse, drawable: refuse, transcriptExtent: refuse, landOnEntry: refuse, isTransient: () => false, retire: refuse, clearDraft: refuse, seedSessionCatalogRow: refuse,
    capture: () => ({ ...placeOf(project.id), foreground: "captured live" }),
  }
  const unmount = project.present(view)
  return { setReady, setUnsettled, unmount }
}

const titles = (projects: ReturnType<typeof terminal>) => projects.tabs().map((tab) => `${tab.project.slice(0, tab.project.lastIndexOf("-"))}: ${tab.title}`)

describe("the projects of one terminal", () => {
  it("connects a project once with its first tab, and releases it when its last tab closed and it is behind", async () => {
    const info = spyOn(Log.create({ service: "terminal-projects" }), "info")
    try {
      const t = terminal()
      t.places.setFront(placed(chat("a"), ALPHA))
      const beta = t.ensure(BETA)
      beta.place.open(chat("one"))
      beta.place.open(chat("two"))
      expect(t.ensure(BETA)).toBe(beta)
      await turn()
      expect(t.connected).toEqual([ALPHA, BETA])

      beta.place.close("one")
      await turn()
      expect(t.released).toEqual([])
      beta.place.close("two")
      await turn()
      expect(t.released).toEqual([BETA])
      expect(t.projects().map((project) => project.id)).toEqual([ALPHA])
      expect(info.mock.calls).toContainEqual(["a project left the terminal", { projectId: BETA, reason: "its last tab closed and nothing waits for an answer or still loads", tabsLeft: 1 }])
    } finally { info.mockRestore() }
  })

  it("keeps a project without tabs while it is in front", async () => {
    const t = terminal()
    t.ensure(BETA)
    t.places.setFront({ project: BETA, target: undefined })
    await turn()
    expect(t.released).toEqual([ALPHA])
    expect(t.front()?.id).toBe(BETA)
  })

  it("keeps a project behind until a close and a message that it sent are answered", async () => {
    const t = terminal()
    const beta = t.ensure(BETA)
    beta.place.open(chat("one"))
    const view = mountView(beta, {})
    await turn()
    void beta.appService.dispatch({ type: "session.close", sessionId: "one" })
    view.setUnsettled(true)
    beta.place.close("one")
    await turn()
    expect(t.released).toEqual([])

    t.answer(BETA, "session.close")
    await turn()
    expect(t.released).toEqual([])
    view.setUnsettled(false)
    await turn()
    expect(t.released).toEqual([BETA])
  })

  it("goes on in the project that another one joined, with the tabs, the chat in front, and what was not sent, also where that project had a place before", async () => {
    const draft = (text: string) => ({ text, pastes: [], attachments: [], caret: text.length })
    const t = terminal({ handed: {
      version: 4, front: ALPHA, tabs: [{ project: ALPHA, sessionId: "a" }, { project: GAMMA, sessionId: "g" }, { project: ALPHA, sessionId: "b" }],
      places: [{ ...placeOf(ALPHA, "b"), drafts: { a: draft("not sent") } }, { ...placeOf(BETA), drafts: { old: draft("kept from before") } }], modal: { kind: "none" },
    } })
    t.continueAs(ALPHA, BETA)
    await turn()
    expect(t.places.tabs().map(({ project, target }) => [project, target])).toEqual([[BETA, chat("a")], [GAMMA, chat("g")], [BETA, chat("b")]])
    expect(t.places.front()).toEqual({ project: BETA, target: chat("b") })
    expect([t.connected, t.released]).toEqual([[ALPHA, BETA], [ALPHA]])
    expect(t.capture()).toEqual([{ ...placeOf(BETA, "b"), drafts: { old: draft("kept from before"), a: draft("not sent") } }])
  })

  it("does not wait for the warming or a presence report of a project that never answers", async () => {
    const t = terminal()
    const beta = t.ensure(BETA)
    beta.place.open(chat("one"))
    await turn()
    void beta.appService.dispatch({ type: "chat.presence" })
    beta.place.close("one")
    await turn()
    expect(t.released).toEqual([BETA])
  })

  it("keeps what the person left in a project that went, for its next connection and for a successor, and does not connect it again by itself", async () => {
    const t = terminal()
    const draft = { text: "unsent words", pastes: [], attachments: [], caret: 3 }
    const left: LaunchProjectPlace = { ...placeOf(BETA, "one"), drafts: { one: draft } }
    const waiting: LaunchProjectPlace = { ...placeOf(GAMMA, "g"), outbox: [{ sessionId: "g", id: "m1", input: { text: "sent words", submissionIds: ["m1"] }, timestamp: 1 }] }
    const empty = "empty-1a2b3c4d"
    for (const place of [left, waiting, placeOf(empty)]) {
      const project = t.ensure(place.project)
      project.place.open(chat("one"))
      // A view that failed or went away hands its place over like this.
      project.hand({ place })
      project.place.close("one")
    }
    await turn()
    expect(t.released).toEqual([BETA, GAMMA, empty])
    // Nothing of a project that left is in front.
    const kept = [{ ...left, foreground: null }, { ...waiting, foreground: null }]
    expect(t.capture()).toEqual(kept)
    expect(t.connected).toEqual([ALPHA, BETA, GAMMA, empty])

    expect(t.ensure(BETA).handed().place).toEqual(kept[0])
    expect(t.ensure(GAMMA).handed().place).toEqual(kept[1])
  })

  it("does work that grows with the tabs, not with their square, when one tab changes", () => {
    const readsFor = (count: number): number => {
      const t = terminal()
      const ids = Array.from({ length: count }, (_, index) => `chat-${index}`)
      for (const id of ids) t.find(ALPHA)!.place.open(chat(id))
      let reads = 0
      const row = (id: string, isBusy: boolean): TabInfo => ({ kind: "session", get id() { reads += 1; return id }, title: id, isForeground: false, isBusy })
      const [rows, setRows] = createSignal(ids.map((id) => row(id, false)))
      mountView(t.find(ALPHA)!, {}, rows).setReady(true)
      expect(t.tabs()).toHaveLength(count)
      reads = 0
      setRows((list) => [...list.slice(0, -1), row(ids.at(-1)!, true)])
      expect(t.tabs().at(-1)?.isBusy).toBe(true)
      return reads
    }
    const [ten, forty] = [readsFor(10), readsFor(40)]
    expect(forty).toBeLessThanOrEqual(4 * ten)
  })

  it("holds the last published settings while the project in front loads its own", async () => {
    const config: RuntimeConfigView = { revision: 1, values: configValues(), status: { kind: "valid" }, warnings: [], diagnostics: [] }
    const t = terminal({ configs: { [ALPHA]: config } })
    await Bun.sleep(1)
    expect(t.config()).toBe(config)
    t.ensure(BETA)
    t.places.setFront(placed(chat("b"), BETA))
    expect(t.front()?.id).toBe(BETA)
    expect(t.config()).toBe(config)
  })

  it("refuses a second project on another machine", () => {
    const t = terminal({ remote: true })
    expect(() => t.ensure(BETA)).toThrow("one project")
    expect(t.connected).toEqual([ALPHA])
  })
})

describe("a terminal that takes the place of another", () => {
  const handed: LaunchState = {
    version: 4,
    front: ALPHA,
    tabs: [
      { project: BETA, sessionId: "same", title: "Copy" },
      { project: ALPHA, sessionId: "same", title: "Original" },
      { project: GAMMA, sessionId: "g" },
    ],
    places: [placeOf(BETA), placeOf(ALPHA, "same"), placeOf(GAMMA)],
    modal: { kind: "theme" },
  }

  it("shows the whole tab bar before any project answers, with one connection, and connects the others when told", () => {
    const t = terminal({ handed })
    expect(titles(t)).toEqual(["beta: Copy", "alpha: Original", "gamma: Opening"])
    expect(t.tabs().map((tab) => tab.isForeground)).toEqual([false, true, false])
    expect(t.connected).toEqual([ALPHA])

    t.connectHanded()
    expect(t.connected).toEqual([ALPHA, BETA, GAMMA])
    expect(t.restores).toEqual([BETA, GAMMA])
    expect(t.front()?.id).toBe(ALPHA)
    // Only the project in front gets the modal that was open.
    expect(t.projects().map((project) => project.handed().modal)).toEqual([{ kind: "theme" }, undefined, undefined])
  })

  it("connects a project without a tab only when it still has a message to send", () => {
    const outbox = [{ sessionId: "b", id: "m1", input: { text: "sent words", submissionIds: ["m1"] }, timestamp: 1 }]
    const drafts = { g: { text: "unsent words", pastes: [], attachments: [], caret: 0 } }
    const places = [placeOf(ALPHA, "same"), { ...placeOf(BETA), outbox }, { ...placeOf(GAMMA), drafts }]
    const t = terminal({ handed: { ...handed, tabs: [{ project: ALPHA, sessionId: "same" }], places } })
    t.connectHanded()
    expect(t.connected).toEqual([ALPHA, BETA])
    expect(t.capture()).toEqual(places.toSorted((a, b) => a.project.localeCompare(b.project)))
  })

  it("replaces a known title once the project names the chat, drops a chat that is gone, and keeps the title of a view that failed", () => {
    const t = terminal({ handed })
    t.connectHanded()
    const beta = mountView(t.find(BETA)!, { same: "Renamed" })
    const gamma = mountView(t.find(GAMMA)!, {})
    expect(titles(t)).toEqual(["beta: Copy", "alpha: Original", "gamma: Opening"])
    beta.setReady(true)
    gamma.setReady(true)
    expect(titles(t)).toEqual(["beta: Renamed", "alpha: Original"])
    beta.unmount()
    expect(titles(t)[0]).toBe("beta: Renamed")
  })

  it("captures every project: a live view, a view that failed, and one that never connected", () => {
    const t = terminal({ handed })
    mountView(t.find(ALPHA)!, {})
    const beta = t.ensure(BETA)
    beta.hand({ place: { ...placeOf(BETA), foreground: "kept from the failure" } })
    expect(t.capture()).toEqual([
      { ...placeOf(ALPHA), foreground: "captured live" },
      { ...placeOf(BETA), foreground: "kept from the failure" },
      placeOf(GAMMA),
    ])
  })
})
