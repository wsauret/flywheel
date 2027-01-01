import { createRoot, createSignal, Show, type Component } from "solid-js"
import type { FrontendMutation } from "../../../../../src/protocol/runtime/app-service-types.js"
import { fakeRuntimeConnection } from "../../../test-support/runtime-connection-fixture.js"
import { createElement, insert, nodes, textContent } from "../../../test-support/render-ownership-host-fixture.js"
import { fakeClient, fakePanelSettings, fakeViewState } from "../../client-context-fixture.js"
import type { ConfirmRequest } from "../../client-context.js"
import { createThemeStyle } from "./theme-style.js"

export function mountAppearance(account = false) {
  return createRoot(dispose => {
    const root = createElement("root")
    const [sheet, setSheet] = createSignal<Component>()
    const [state, publish] = createSignal(fakeViewState({ settings: fakePanelSettings({ fontTipDismissed: false }) }))
    const style = createThemeStyle(() => state().settings?.theme, account)
    const mutations: FrontendMutation[] = []
    const confirmations: ConfirmRequest[] = []
    const reports: string[] = []
    let answer = false
    let fontFails = false
    const client = fakeClient({
      state,
      openLocalSheet: (component: Component) => setSheet(() => component),
      closeSheet: () => setSheet(undefined),
      report: (_, message) => { reports.push(message) },
      confirm: async request => { confirmations.push(request); return answer },
      connection: fakeRuntimeConnection({
        onDispatch: request => { mutations.push(request) },
        queries: { fontStatus: () => {
          if (fontFails) throw new Error("offline")
          return { installed: false, installable: true, message: "Not installed" }
        } },
        mutations: {
          "font.install": () => ({ ok: false, error: "Installation refused" }),
          "config.mutate": () => ({ kind: "stale", message: "The configuration changed before this update. Try again." }),
        },
      }),
    })
    insert(root, <Show when={sheet()} keyed>{Surface => <Surface />}</Show>)
    type Node = ReturnType<typeof createElement>
    /** What a screen reader gets, without the sample of a theme. */
    const spoken = (node: Node): string => node.properties["aria-hidden"] === "true" ? "" : node.children.length > 0 ? node.children.map(spoken).join("") : textContent(node)
    const row = (label: string) => nodes(root).find(node => node.tag === "button" && spoken(node).startsWith(label))
    const gallery = () => nodes(root).find(node => node.properties.class === "theme-gallery")
    return {
      dispose, mutations, reports, confirmations, row, style,
      text: () => textContent(root),
      tiles: () => gallery()?.children.map(tile => ({ tile, name: spoken(tile).trim(), preview: tile.children.find(node => node.properties.class === "theme-preview") })) ?? [],
      focused: (node: Node) => root.ownerDocument.activeElement === node,
      /** Presses a key on the focused tile of a gallery that shows `columns` tiles in a row. */
      pressInGallery(key: string, columns: number) {
        const grid = gallery()
        const press = grid?.properties.onKeyDown
        if (!grid || typeof press !== "function") throw new TypeError("No theme gallery")
        for (const [at, tile] of grid.children.entries()) tile.properties.offsetTop = Math.floor(at / columns) * 100
        let prevented = false
        press({ key, currentTarget: grid, preventDefault() { prevented = true } })
        return prevented
      },
      publish: (theme: string, fontTipDismissed = false) => publish({ ...state(), settings: fakePanelSettings({ theme, fontTipDismissed }) }),
      confirm: () => { answer = true },
      failFont: (fails: boolean) => { fontFails = fails },
      search(query: string) {
        const input = nodes(root).find(node => node.properties.class === "sheet-search")?.properties.onInput
        if (typeof input !== "function") throw new TypeError("No search field")
        input({ currentTarget: { value: query } })
      },
      /** The line that a search without a match shows. */
      noMatch: () => nodes(root).find(node => node.tag === "div" && textContent(node) === "No matching themes" && node.properties.class === "sheet-section"),
      open: (id: "theme" | "font", argument?: string) => client.openSurface(id, { argument }),
      click(label: string) {
        const click = row(label)?.properties.onClick
        if (typeof click !== "function") throw new TypeError(`No button for ${label}`)
        click()
      },
    }
  })
}
