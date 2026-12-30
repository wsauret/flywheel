import { currentHeld } from "../../../../../../tests/helpers/current-held.js"
import { createRoot, createSignal, Show, type Component } from "solid-js"

import { PROMPT_SECTION_SWITCHES, type PromptSectionPreview } from "../../../../../../src/protocol/settings/prompt-sections.js"
import type { InlineSettingAction } from "../../../../client/settings-actions.js"
import { createElement, insert, nodes, textContent, type FixtureEvent, withPointer } from "../../../../test-support/render-ownership-host-fixture.js"
import { fakeRuntimeConnection } from "../../../../test-support/runtime-connection-fixture.js"
import { settle } from "../../../../test-support/session-connection-fixture.js"
import { ClientContext } from "../../../client-context.js"
import { fakeClient, fakeClientActions, fakePanelSettings, fakeViewState } from "../../../client-context-fixture.js"
import { SettingsSheet } from "../settings-sheet.js"

type FixtureNode = ReturnType<typeof createElement>

/** Settings, and the view of the built-in instructions that it opens, over one chat. `answer` gives the nine texts of
 *  each read. The rows are 40 high. The preview stands beside them, or under the highlighted row with `narrow`. */
export function mountInstructions({ answer, narrow = false, noChat = false }: {
  readonly answer: () => readonly PromptSectionPreview[] | Promise<readonly PromptSectionPreview[]>
  readonly narrow?: boolean
  readonly noChat?: boolean
}) {
  return createRoot((dispose) => {
    const root = createElement("root")
    const [sheet, setSheet] = createSignal<Component>()
    let chat = noChat ? undefined : "chat"
    const frame = (disabledPromptSections: readonly string[]) =>
      fakeViewState({ ...(chat === undefined ? {} : { sessionId: "agent", rootSessionId: chat }), panelSettings: currentHeld(fakePanelSettings({ disabledPromptSections })) })
    const [state, setState] = createSignal(frame([]))
    const writes: InlineSettingAction[] = []
    const reads: string[] = []
    const client = fakeClient({
      state,
      openLocalSheet: (component) => setSheet(() => component),
      closeSheet: () => setSheet(undefined),
      connection: fakeRuntimeConnection({ queries: { promptSections: ({ sessionId }) => { reads.push(sessionId); return answer() } } }),
      actions: fakeClientActions({ applySetting: async (action) => { writes.push(action); return { kind: "applied" } } }),
    })
    withPointer("fine", () => insert(root, <ClientContext.Provider value={client}><SettingsSheet /><Show when={sheet()} keyed>{Surface => <Surface />}</Show></ClientContext.Provider>))

    const classes = (node: FixtureNode) => [...String(node.properties.class ?? "").split(" "), ...Object.entries(node.properties.classList ?? {}).flatMap(([name, held]) => held ? [name] : [])]
    const find = (name: string) => nodes(root).find((node) => classes(node).includes(name))
    const rows = () => nodes(root).filter((node) => classes(node).includes("instructions-row"))
    const row = (label: string) => rows().find((node) => nodes(node).some((child) => classes(child).includes("sheet-row-label") && textContent(child) === label))
    const nameOf = (label: string) => row(label)?.children[0]
    const orderOf = (node: FixtureNode | undefined) => Number(new Map(Object.entries(node?.properties.style ?? {})).get("order"))
    const fire = (node: FixtureNode | undefined, handler: string, event: FixtureEvent = {}) => {
      const listener = node?.properties[handler]
      if (typeof listener !== "function") throw new TypeError(`No ${handler} on the control`)
      listener({ currentTarget: node, target: node, preventDefault() {}, stopPropagation() {}, ...event })
    }
    /** Lays the view out as its stylesheet does, from the order of the rows and of the open preview. */
    const layOut = () => {
      const preview = find("instructions-preview")
      const open = () => narrow && preview !== undefined && classes(preview).includes("tapped")
      const page = nodes(root).findLast((node) => classes(node).includes("sheet-body"))
      const box = (node: FixtureNode, top: () => number, height: number, left: number, right: number) => {
        node.getBoundingClientRect = () => ({ top: top() - (page?.scrollTop ?? 0), bottom: top() + height, height, width: right - left, left, right })
      }
      for (const [index, node] of rows().entries()) {
        const top = () => index * 40 + (open() && orderOf(preview) < orderOf(node) ? 300 : 0)
        box(node, top, 40, 0, 300)
        if (node.children[0]) box(node.children[0], top, 40, 0, 250)
      }
      if (preview) box(preview, () => 0, 300, narrow ? 0 : 310, narrow ? 300 : 700)
    }
    const laidOut = (act: () => void) => { layOut(); act() }
    return {
      dispose, writes, reads, settle, row,
      /** Opens the settings result that a search for `query` names `label`. */
      open(query: string, label: string) {
        fire(nodes(root).find((node) => node.properties["aria-label"] === "Search settings"), "onInput", { currentTarget: { value: query } })
        fire(nodes(root).find((node) => node.tag === "button" && nodes(node).some((child) => classes(child).includes("sheet-row-label") && textContent(child) === label)), "onClick")
      },
      hover: (label: string) => laidOut(() => fire(row(label), "onPointerEnter")),
      focus: (label: string) => laidOut(() => fire(row(label), "onFocusIn")),
      tap: (label: string) => laidOut(() => fire(nameOf(label), "onClick")),
      toggle: (label: string) => nodes(root).find((node) => node.properties.role === "switch" && node.properties["aria-label"] === label),
      press: (label: string) => laidOut(() => {
        const control = nodes(root).find((node) => node.properties.role === "switch" && node.properties["aria-label"] === label)
        fire(row(label), "onFocusIn")
        fire(control, "onClick")
      }),
      button: (label: string) => nodes(root).find((node) => node.tag === "button" && textContent(node) === label),
      click: (label: string) => fire(nodes(root).find((node) => node.tag === "button" && textContent(node) === label), "onClick"),
      /** Brings another chat to the front, or none. */
      show: (next: string | undefined) => { chat = next; setState(frame([])) },
      publish: (disabled: readonly string[]) => setState(frame(disabled)),
      detail: (label: string) => nodes(row(label) ?? root).filter((node) => classes(node).includes("sheet-row-detail")).map(textContent)[0],
      preview: () => find("instructions-preview"),
      isOpen: () => classes(find("instructions-preview") ?? root).includes("tapped"),
      /** The label of the row that the preview stands under. */
      under: () => PROMPT_SECTION_SWITCHES.find(({ name }) => orderOf(row(name)) + 1 === orderOf(find("instructions-preview")))?.name,
      head: () => textContent(find("instructions-head") ?? root),
      text: () => textContent(find("instructions-text") ?? root),
      textBox: () => find("instructions-text"),
      page: () => nodes(root).findLast((node) => classes(node).includes("sheet-body")),
      passages: () => nodes(root).filter((node) => classes(node).includes("instructions-passage")).map(textContent),
      passageNodes: () => nodes(root).filter((node) => classes(node).includes("instructions-passage")),
      all: () => textContent(root),
      /** The strip of the front sheet that says why its content was not updated. */
      notice: () => find("sheet-notice"),
      noticeText: () => textContent(find("sheet-notice") ?? createElement("none")),
      header: () => textContent(nodes(root).findLast((node) => classes(node).includes("sheet-header")) ?? root),
      /** The classes of the first element in the text pane: the place and type of its words. */
      wordsClass: () => { const pane = find("instructions-text")?.children[0]; return pane === undefined ? undefined : nodes(pane).filter((node) => node !== pane).map(({ properties }) => properties.class).find((name) => name !== undefined) },
    }
  })
}
