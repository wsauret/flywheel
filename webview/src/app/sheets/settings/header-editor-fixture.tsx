import { createRoot, createSignal, Show, type Component } from "solid-js"

import { DEFAULT_HEADER } from "../../../../../src/protocol/client/session/header/header-choice.js"
import type { InlineSettingAction, SettingOutcome } from "../../../client/settings-actions.js"
import { currentHeld } from "../../../../../tests/helpers/current-held.js"
import { createElement, insert, nodes, resizeElements, textContent, type FixtureEvent } from "../../../test-support/render-ownership-host-fixture.js"
import { settle } from "../../../test-support/session-connection-fixture.js"
import { ClientContext } from "../../client-context.js"
import { fakeClient, fakeClientActions, fakePanelSettings, fakeSessionSummary, fakeViewState } from "../../client-context-fixture.js"
import { HeaderReadings } from "../../toolbar/readings/header-readings.js"

type FixtureNode = ReturnType<typeof createElement>

/** Opens the header editor over one chat with known usage. Each write settles
 *  with `saved`. `withHeader` also mounts the chat header's readings, and
 *  `newChat` leaves the chat without usage. */
export function mountHeaderEditor(header: readonly string[] = DEFAULT_HEADER, options: { readonly withHeader?: boolean; readonly saved?: Promise<SettingOutcome>; readonly newChat?: boolean } = {}) {
  return createRoot((dispose) => {
    const root = createElement("root")
    const [sheet, setSheet] = createSignal<Component>()
    const settings = (fields: { readonly header: readonly string[]; readonly headerTabs: number }) => fakePanelSettings({ moduleIds: ["subscription-usage"], ...fields })
    const [state, setState] = createSignal(fakeViewState({
      projectRoot: "/work/tidewater", sessionId: "chat", sessions: [fakeSessionSummary({ id: "chat", kind: "chat", title: "Chat" })],
      budget: options.newChat === true
        ? { totalsLoading: false, totalTokens: 0, contextPromptTokens: 0, cost: 0, billedCost: 0, priceUnavailable: false, contextPercent: 0, compactionThreshold: 100_000 }
        : { totalsLoading: false, totalTokens: 10, contextPromptTokens: 4000, cost: 1.25, billedCost: 0.5, priceUnavailable: false, contextPercent: 25, compactionThreshold: 100_000 },
      panelSettings: currentHeld(settings({ header, headerTabs: 1 })),
    }))
    const writes: InlineSettingAction[] = []
    const client = fakeClient({
      state,
      openLocalSheet: (component) => setSheet(() => component),
      closeSheet: () => setSheet(undefined),
      actions: fakeClientActions({ applySetting: async (action) => { writes.push(action); return await (options.saved ?? { kind: "applied" }) } }),
    })
    insert(root, <ClientContext.Provider value={client}><Show when={options.withHeader}><HeaderReadings twoLines={createSignal(false)}>Chat</HeaderReadings></Show><Show when={sheet()} keyed>{Surface => <Surface />}</Show></ClientContext.Provider>)
    const fit = nodes(root).find((node) => node.properties.class === "toolbar-fit")
    if (fit) { fit.properties.rectWidth = 1000; resizeElements() }
    client.openSurface("header")
    const headerNodes = () => nodes(root).find((node) => node.properties.class === "toolbar-reading-list")?.children
    const list = () => nodes(root).find((node) => node.properties.class === "header-rows")
    const title = () => nodes(root).find((node) => node.properties.class === "sheet-title")
    const labelled = (label: string) => nodes(root).find((node) => String(node.properties["aria-label"]).startsWith(label))
    const fire = (node: FixtureNode | undefined, handler: string, event: FixtureEvent = {}) => {
      const listener = node?.properties[handler]
      if (typeof listener !== "function") throw new TypeError(`No ${handler} on the control`)
      listener({ currentTarget: node, target: node, preventDefault() {}, stopPropagation() {}, ...event })
    }
    return {
      dispose, writes, fire,
      title: () => textContent(title() ?? root),
      titleMark: () => nodes(title() ?? root).filter((node) => node.properties.class === "sheet-row-mark").map(textContent),
      handle: (label: string) => labelled(`Move ${label}`),
      toggle: (label: string) => nodes(root).find((node) => node.properties.role === "switch" && node.properties["aria-label"] === label),
      row: (label: string) => list()?.children.find((node) => textContent(node).includes(label)),
      lines: () => list()?.children.map((node) => {
        const words = nodes(node).filter((child) => ["sheet-row-label", "sheet-row-detail"].includes(String(child.properties.class))).map(textContent)
        return words.length === 0 ? textContent(node) : words.join(": ")
      }),
      headerNodes, headerTexts: () => headerNodes()?.map(textContent),
      /** The texts of the header that are drawn as placeholders. */
      placeholders: () => (headerNodes() ?? []).flatMap(nodes).filter((node) => String(node.properties.class).split(" ").includes("reading-muted")).map(textContent),
      open: () => client.openSurface("header"),
      close: () => client.closeSheet(),
      isOpen: () => list() !== undefined,
      headerOrders: () => headerNodes()?.map((node) => new Map(Object.entries(node.properties.style ?? {})).get("order")),
      /** The pointer events of one gesture on the open editor's scrim, over a
       *  header whose readings are 100 wide from 0 on and end in a control 20
       *  wide. Each answers whether it kept the browser from moving the focus. */
      scrim(pointerType: string) {
        const scrim = nodes(root).find((node) => String(node.properties.class).includes("sheet-scrim"))
        const readings = headerNodes() ?? []
        const place = (node: FixtureNode | undefined, left: number, width: number) => {
          if (node) node.getBoundingClientRect = () => ({ top: 0, bottom: 20, height: 20, width, left, right: left + width })
        }
        for (const [index, node] of readings.entries()) place(node, index * 100, 100)
        place(nodes(root).find((node) => node.properties.class === "toolbar-readings"), 0, readings.length * 100 + 20)
        const base = { pointerId: 3, pointerType, button: 0 }
        return {
          down(clientX: number, clientY = 10) {
            let prevented = false
            fire(scrim, "onPointerDown", { ...base, clientX, clientY })
            fire(scrim, "onMouseDown", { button: 0, preventDefault() { prevented = true } })
            return prevented
          },
          move: (clientX: number, clientY = 10) => fire(scrim, "onPointerMove", { ...base, clientX, clientY, buttons: 1 }),
          up(clientX: number, clientY = 10) {
            fire(scrim, "onPointerUp", { ...base, clientX, clientY })
            fire(scrim, "onClick", { detail: 1 })
          },
        }
      },
      text: () => textContent(root),
      button: (label: string) => nodes(root).find((node) => node.tag === "button" && textContent(node) === label),
      tabs: () => labelled("Tabs always shown: "),
      tabsInput: () => nodes(root).find((node) => node.tag === "input"),
      settle,
      leaveOut: (ids: readonly string[]) => client.header.hidden[1](ids),
      publish: (ids: readonly string[], headerTabs = 1) => setState((frame) => {
        const next = settings({ header: ids, headerTabs })
        return { ...frame, settings: next, panelSettings: currentHeld(next) }
      }),
      /** The inline `order` of each line that has one, by its text. */
      orders: () => Object.fromEntries((list()?.children ?? []).flatMap((node) => {
        const order = new Map(Object.entries(node.properties.style ?? {})).get("order")
        const label = nodes(node).find((child) => child.properties.class === "sheet-row-label")
        return order === undefined || label === undefined ? [] : [[textContent(label), order]]
      })),
      /** Drags the handle of `label` by touch from its row to the row at `to`, over rows that are 40 high. */
      drag(label: string, to: number, beforeRelease: () => void = () => {}) {
        const rows = list()?.children ?? []
        for (const [index, row] of rows.entries()) row.getBoundingClientRect = () => ({ top: index * 40, bottom: index * 40 + 40, height: 40, width: 300, left: 0, right: 300 })
        const from = rows.findIndex((node) => textContent(node).includes(label)) * 40 + 20
        const base = { pointerId: 7, pointerType: "touch", button: 0, clientX: 0 }
        fire(labelled(`Move ${label}`), "onPointerDown", { ...base, clientY: from })
        fire(list(), "onPointerMove", { ...base, clientY: to * 40 + 10, buttons: 1 })
        beforeRelease()
        fire(list(), "onPointerUp", { ...base, clientY: to * 40 + 10 })
      },
    }
  })
}
