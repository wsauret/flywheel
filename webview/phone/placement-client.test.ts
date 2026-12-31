import { expect, test } from "bun:test"

import type { ClientCommand } from "../../src/protocol/client/host/host-contract.js"
import { createRoot, createSignal } from "solid-js"
import { mountPerPlacement } from "./placement-client.js"
import type { AccountTarget, ClientHandle } from "../src/host.js"
import type { MachinePickerSnapshot } from "../../src/protocol/modules/remote/machine-picker.js"
import type { RemoteSelection } from "../../src/protocol/modules/remote/relay-device.js"
import type { SelectTarget } from "./relay-host.js"
import { inputScopeOf } from "./selection-state.js"
import { createScreenStack, type HistoryEntryState, type ScreenStack } from "../src/app/screens/screen-stack.js"
import { sessionOf } from "../src/client/session/navigation/history-place.js"
import { memoryNavigation } from "../src/test-support/browser-history-fixture.js"
import { decodeInputReloadCheckpoint } from "../src/client/input/input-reload-checkpoint.js"
import { readShownChat, writeShownChat } from "../src/client/reading/shown-chat.js"
import { memoryStorage, refusingStorage } from "../src/test-support/browser-storage-fixture.js"
import type { NotificationAddress } from "../../src/protocol/modules/remote/notification-address.js"

const leaveProject: ClientHandle["leaveProject"] = async (commit) => { commit() }
const snapshot = (selected?: RemoteSelection): MachinePickerSnapshot => ({ deviceLabel: "Phone", selected, runtimes: [], pairing: { status: "idle" } })

test("input checkpoints belong to the selected runtime and placement, not the phone page or bundle", () => {
  const selected = { runtimeId: "machine", placementId: "windows" }
  const saved = { version: 1, scope: JSON.stringify(selected), composer: { sessionId: "chat", active: { text: "windows draft", attachments: [] }, drafts: {}, questions: {} } }
  expect(decodeInputReloadCheckpoint(saved, JSON.stringify({ ...selected, placementId: "wsl:Debian" }))).toBeUndefined()
  expect(decodeInputReloadCheckpoint(saved, JSON.stringify({ ...selected, runtimeId: "other-machine" }))).toBeUndefined()
  expect(decodeInputReloadCheckpoint(saved, JSON.stringify(selected))?.composer?.active.text).toBe("windows draft")
})

test("a client replacement delivers an unfinished action once, only to the original project", () => {
  const target = { kind: "session", sessionId: "same", action: "rename" } as const
  for (const scope of ["studio", "elsewhere"]) {
    const { navigation } = memoryNavigation()
    navigation.replaceState({ flywheelScreen: "sessions", flywheelAccountScope: "studio", flywheelAccountTarget: target })
    const targets: (AccountTarget | undefined)[] = []
    for (let load = 0; load < 2; load++) {
      const placement = mountPerPlacement({
        capability: { select() {}, snapshot }, onSelectionChange: () => () => {},
      }, (session, _notification, _select, initial) => {
        expect(session).toBeUndefined()
        targets.push(initial)
        return { command() {}, leaveProject, dispose() {} }
      }, { navigation, shownChat: () => "other", inputScope: () => scope })
      placement.handle.dispose()
    }
    expect(targets).toEqual([scope === "studio" ? target : undefined, undefined])
  }
})
const OPEN_CHAT = { flywheelScreen: "chat", flywheelSession: "kept" }

/** A relay whose choices the test makes, a page on the history `entry` with
 *  the chat `shown` last on screen, and a record of every client mount. */
function harness({ address, entry, shown }: { readonly address?: NotificationAddress; readonly entry?: HistoryEntryState; readonly shown?: () => string | undefined } = {}) {
  let choose: (placementChanged: boolean) => void = () => {}
  const mounts: { readonly commands: ClientCommand[]; disposed: boolean; readonly initialSessionId?: string; readonly notification?: NotificationAddress }[] = []
  const selected: RemoteSelection[] = []
  let selectedKey = ""
  let leaves = 0
  const { navigation } = memoryNavigation()
  if (entry !== undefined) navigation.replaceState(entry)
  const placement = mountPerPlacement(
    { capability: { select: (selection) => { selected.push(selection); const key = `${selection.runtimeId}:${selection.placementId}`; const changed = key !== selectedKey; selectedKey = key; choose(changed) }, snapshot: () => snapshot(selected.at(-1)) }, onSelectionChange(listener) { choose = listener; return () => {} } },
    (sessionId, notification) => {
      const commands: ClientCommand[] = []
      const mount = { commands, disposed: false, ...(sessionId === undefined ? {} : { initialSessionId: sessionId }), ...(notification === undefined ? {} : { notification }) }
      mounts.push(mount)
      return { command: (command) => { mount.commands.push(command) }, async leaveProject(commit) { leaves++; commit() }, dispose() { mount.disposed = true } }
    },
    { navigation, shownChat: shown ?? (() => undefined) },
    address,
  )
  return { placement, mounts, selected, leaves: () => leaves, choose: (placementChanged: boolean) => choose(placementChanged) }
}

test("switching projects drops the notification session and reselecting keeps the new client and lane", () => {
  const address = { sessionId: "run-1", selection: { runtimeId: "studio", placementId: "project" }, attention: false }
  const { placement, mounts, choose } = harness({ address })
  const first = placement.handle
  choose(true)
  expect(mounts).toEqual([{ commands: [], disposed: true, initialSessionId: "run-1", notification: address }, { commands: [], disposed: false }])
  expect(placement.handle).not.toBe(first)
  // A reconnect would close a working lane and make every view read again (PI-REMOTE-007).
  const current = placement.handle
  choose(false)
  expect(placement.handle).toBe(current)
  expect(mounts).toHaveLength(2)
  expect(mounts[1]).toEqual({ commands: [{ type: "ensureConnected" }], disposed: false })
  placement.handle.command({ type: "openSurface", surface: "runtimes" })
  expect(mounts[1]?.commands).toEqual([{ type: "ensureConnected" }, { type: "openSurface", surface: "runtimes" }])
})

test("an open app selects the notification project before delivering attention, also to the same session", () => {
  const h = harness()
  const address = { sessionId: "chat", selection: { runtimeId: "studio", placementId: "project" }, attention: true }
  h.placement.openAddress(address)
  expect(h.selected).toEqual([address.selection])
  expect(h.mounts).toHaveLength(2)
  expect(h.mounts[1]).toEqual({ commands: [], disposed: false, initialSessionId: "chat", notification: address })
  h.placement.openAddress(address)
  expect(h.mounts[1]?.commands).toEqual([{ type: "ensureConnected" }, { type: "attendQuestion", sessionId: "chat" }])
  h.placement.openAddress({ ...address, attention: false })
  expect(h.mounts[1]?.commands.at(-1)).toEqual({ type: "selectSession", sessionId: "chat", atNewest: true })
  expect(h.leaves()).toBe(0)
  h.placement.openAddress({ ...address, selection: { runtimeId: "studio", placementId: "other" } })
  expect([h.leaves(), h.mounts.length]).toEqual([1, 3])
})

test("a page opens on its notification's chat, else what its history entry names, else the chat last on screen", () => {
  const address = { sessionId: "chat", selection: { runtimeId: "studio", placementId: "project" }, attention: true }
  const shown = () => "last-shown"
  // An entry is no notification, so it asks for no attention and a reload does not write it to the address.
  expect(harness({ entry: OPEN_CHAT, shown }).mounts).toEqual([{ commands: [], disposed: false, initialSessionId: "kept" }])
  expect(harness({ address, entry: OPEN_CHAT, shown }).mounts).toEqual([{ commands: [], disposed: false, initialSessionId: "chat", notification: address }])
  for (const entry of [{ flywheelScreen: "sessions" }, { flywheelScreen: "chat" }]) expect(harness({ entry, shown }).mounts).toEqual([{ commands: [], disposed: false }])
  expect(harness({ shown }).mounts).toEqual([{ commands: [], disposed: false, initialSessionId: "last-shown" }])
  expect(harness().mounts).toEqual([{ commands: [], disposed: false }])
})

test("another project, or a notification, opens its own chat over the list, whatever entry the page stands on", () => {
  const first = { runtimeId: "studio", placementId: "first" }
  const second = { runtimeId: "studio", placementId: "second" }
  for (const levels of [0, 2]) for (const opens of ["record", "notification", "list", "page", "account"] as const) {
    const history = memoryNavigation({ deferred: true })
    history.navigation.replaceState({ flywheelScreen: "sessions" })
    history.navigation.pushState(OPEN_CHAT)
    // The levels that a workflow's agent view writes over its chat.
    for (let level = 0; level < levels; level += 1) history.navigation.pushState({ ...OPEN_CHAT, flywheelPlace: { level }, flywheelDepth: level + 2 })
    const shown = new Map<unknown, string | undefined>([[first, "kept"], [second, opens === "list" ? undefined : "recorded"]])
    let selected = first
    let choose: (placementChanged: boolean) => void = () => {}
    const stacks: ScreenStack[] = []
    const address = { sessionId: "addressed", selection: opens === "page" ? first : second, attention: false }
    let chooseTarget: SelectTarget | undefined
    const placement = mountPerPlacement(
      { capability: { select: (selection) => { const changed = selection !== selected; selected = selection; choose(changed) }, snapshot: () => snapshot(selected) }, onSelectionChange(listener) { choose = listener; return () => {} } },
      (addressed, _notification, select) => createRoot((dispose) => {
        chooseTarget = select
        const scope = selected
        const [selectedSessionId, selectSession] = createSignal<string>()
        stacks.push(createScreenStack(() => undefined, {
          addressed, selectedSessionId, selectSession, parentSessionId: () => undefined,
          shown: (sessionId) => { shown.set(scope, sessionId) },
        }, history.navigation))
        return { command() {}, leaveProject, dispose }
      }),
      { navigation: history.navigation, shownChat: () => shown.get(selected) },
      opens === "page" ? address : undefined,
    )
    if (opens === "account") chooseTarget!(second, { kind: "session", sessionId: "addressed" })
    else if (opens === "notification") placement.openAddress(address)
    else if (opens !== "page") { selected = second; choose(true) }
    const expected = opens === "record" ? "recorded" : opens === "list" ? undefined : "addressed"
    const stack = stacks.at(-1)
    const check = () => {
      expect(stack?.screen()).toBe(expected === undefined ? "sessions" : "chat")
      expect(shown.get(selected)).toBe(expected)
      expect(sessionOf(history.navigation.state)).not.toBe("kept")
    }
    check()
    history.settle()
    check()
    expect(sessionOf(history.navigation.state)).toBe(expected)
    expect(stack?.canForward()).toBe(false)
    expect(history.below()).toBe(expected === undefined ? 0 : 1)
    stack?.back()
    history.settle()
    expect(stack?.screen()).toBe("sessions")
    expect([history.below(), history.left()]).toEqual([0, false])
    placement.handle.dispose()
  }
})

test("Forward after switching projects for message search cannot open the previous project's chat", () => {
  const memory = memoryNavigation({ deferred: true })
  const first = { runtimeId: "studio", placementId: "one" }
  const second = { ...first, placementId: "two" }
  let current = first
  let changed: (different: boolean) => void
  let open: SelectTarget
  let stack: ScreenStack
  const selected: string[] = []
  const page = mountPerPlacement({
    capability: { select(selection) { current = selection; changed(true) }, snapshot: () => snapshot(current) },
    onSelectionChange(listener) { changed = listener; return () => {} },
  }, (_, _notification, select) => createRoot(dispose => {
    open = select
    stack = createScreenStack(() => undefined, {
      selectedSessionId: () => undefined, selectSession: id => selected.push(id), parentSessionId: () => undefined,
    }, memory.navigation)
    return { command() {}, leaveProject, dispose }
  }), { navigation: memory.navigation, shownChat: () => undefined, inputScope: () => inputScopeOf(current) })
  try {
    stack!.openChat("same")
    memory.navigation.back()
    memory.settle()
    open!(second, { kind: "search", query: "messages" })
    memory.navigation.forward()
    memory.settle()
    expect(selected).toEqual(["same"])
    expect(stack!.screen()).toBe("sessions")
    expect(memory.below()).toBe(0)
    stack!.openChat("second")
    stack!.back()
    memory.settle()
    stack!.forward()
    memory.settle()
    expect(selected).toEqual(["same", "second", "second"])
    // The machine can resolve an earlier placement id without remounting.
    current = { ...second, placementId: "resolved" }
    changed!(false)
    stack!.openChat("resolved")
    stack!.back()
    memory.settle()
    stack!.forward()
    memory.settle()
    expect(stack!.screen()).toBe("chat")
  } finally { page.handle.dispose() }
})

test("a reload restores only a chat entry of this exact placement", () => {
  for (const scope of ["here", "away"]) {
    const { navigation } = memoryNavigation()
    navigation.replaceState({ ...OPEN_CHAT, flywheelAccountScope: "here", flywheelPlace: { level: 1 } })
    mountPerPlacement({ capability: { select() {}, snapshot }, onSelectionChange: () => () => {} }, id => {
      expect(id).toBe(scope === "here" ? "kept" : undefined)
      return { command() {}, leaveProject, dispose() {} }
    }, { navigation, shownChat: () => undefined, inputScope: () => scope })
  }
})

test("the chat on screen is kept for each project, and a browser that refuses storage keeps none", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
  const use = (value: typeof refusingStorage | ReturnType<typeof memoryStorage>) => { Object.defineProperty(globalThis, "localStorage", { configurable: true, value }) }
  try {
    use(memoryStorage())
    const studio = inputScopeOf({ runtimeId: "studio", placementId: "project" })
    const laptop = inputScopeOf({ runtimeId: "laptop", placementId: "project" })
    writeShownChat(studio, "a")
    writeShownChat(laptop, "b")
    expect([readShownChat(studio), readShownChat(laptop)]).toEqual(["a", "b"])
    writeShownChat(studio, undefined)
    expect([readShownChat(studio), readShownChat(laptop)]).toEqual([undefined, "b"])
    use(refusingStorage)
    writeShownChat(studio, "a")
    expect(readShownChat(studio)).toBeUndefined()
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous)
    else Reflect.deleteProperty(globalThis, "localStorage")
  }
})
