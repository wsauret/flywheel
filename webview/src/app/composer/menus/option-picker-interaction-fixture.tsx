import { createRoot, createSignal } from "solid-js"
import { fakeClient, fakeClientActions, fakeRuntimeSession, fakeViewState } from "../../client-context-fixture.js"
import type { ProjectFileEntry } from "../../../../../src/protocol/transcript/transcript-protocol-types.js"
import { FindBar } from "../../transcript/reading/find-bar.js"
import { createMentionPanel } from "./mention-panel.js"
import { createElement, insert, nodes } from "../../../test-support/render-ownership-host-fixture.js"

/** Mounts the real mention panel and file action over searches that a test answers itself. */
export function mountMentionPanel() {
  const picked: string[] = []
  const searches: { readonly query: string; readonly answer: (entries: readonly ProjectFileEntry[]) => void; readonly fail: (cause: Error) => void }[] = []
  const session = fakeRuntimeSession({
    projectFiles: ({ query }) => new Promise((resolve, fail) => { searches.push({ query, answer: entries => { resolve({ entries, total: entries.length }) }, fail }) }),
  })
  const client = fakeClient({ actions: fakeClientActions({}, session) })
  return createRoot(dispose => {
    const root = createElement("root")
    const [query, type] = createSignal<string>()
    const mention = createMentionPanel({ client, token: () => { const text = query(); return text === undefined ? undefined : { query: text, start: 0, end: text.length + 1 } }, pick: value => picked.push(value.path) })
    insert(root, mention.view)
    const rows = () => nodes(root).filter(node => node.properties.role === "option")
    const send = (row: number, kind: "onPointerDown" | "onClick") => {
      const handler = rows()[row]?.properties[kind]
      if (typeof handler !== "function") throw new TypeError(`No ${kind} on row ${row}`)
      handler({ preventDefault() {} })
    }
    return {
      dispose, picked, searches, type, rows,
      panel: () => nodes(root).find(node => String(node.properties.class).includes("mention-panel")),
      status: () => nodes(root).find(node => node.properties.role === "status"),
      retry: () => nodes(root).find(node => node.tag === "button" && node.textContent === "Retry"),
      /** Puts the pointer on a row, as a browser also does when a row moves under a still pointer. */
      point(row: number) {
        const enter = rows()[row]?.properties.onMouseEnter
        if (typeof enter !== "function") throw new TypeError(`No row ${row}`)
        enter()
      },
      /** Puts a finger down on a row. */
      touch: (row: number) => { send(row, "onPointerDown") },
      /** Lifts the finger. The browser clicks the row that is there now. */
      lift: (row: number) => { send(row, "onClick") },
      paths: () => rows().map(node => node.textContent),
      highlighted: () => rows().find(node => node.properties["data-active"] === true)?.textContent,
      /** Whether the panel took the key from the composer. */
      key(key: string) {
        const event = { key, preventDefault() {} }
        // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: the panel reads only these fields of a key event
        return mention.onKeyDown(event as KeyboardEvent)
      },
    }
  })
}

/** Mounts the real find and mention pickers with deterministic search responses. */
export function mountOptionPickers() {
  const opened: string[] = []
  const picked: ProjectFileEntry[] = []
  const pages: number[] = []
  const entry = { path: "src/app.ts", directory: false }
  const view = fakeViewState({ sessionId: "chat" })
  const client = fakeClient({
    state: () => view,
    actions: fakeClientActions({
      projectFiles: async () => ({ kind: "found", entries: [entry] }),
      searchTranscripts: async ({ page }) => {
        pages.push(page)
        return { total: 2, page, pageSize: 1, hits: [{ sessionId: "chat", entryId: `entry-${page}`, role: "assistant", snippet: "match" }] }
      },
      openAround: async (_sessionId, entryId) => { opened.push(entryId); return "block" },
    }),
  })
  Reflect.set(globalThis, "__flywheelOptionPickerClient", client)
  return createRoot(dispose => {
    const root = createElement("root")
    root.properties.class = "pane-resident"
    const mention = createMentionPanel({ client, token: () => ({ query: "app", start: 0, end: 4 }), pick: value => picked.push(value) })
    insert(root, mention.view)
    insert(root, () => <FindBar query="" onClose={() => {}} />)
    const input = nodes(root).find(node => node.tag === "input")!
    const invoke = (node: ReturnType<typeof nodes>[number], kind: string, event: { readonly currentTarget: { readonly value: string } } | { preventDefault(): void }) => {
      const handler = node.properties[kind]
      if (typeof handler !== "function") throw new TypeError(`No ${kind} handler`)
      handler(event)
    }
    return {
      opened, picked, pages,
      query() { invoke(input, "onInput", { currentTarget: { value: "match" } }) },
      press(surface: "find" | "mention" | "more", kind: "onPointerDown" | "onMouseDown" | "onClick") {
        const node = nodes(root).find(candidate => surface === "mention" ? candidate.properties.role === "option" && candidate.tag === "div"
          : surface === "find" ? candidate.properties.role === "option" && candidate.tag === "li"
            : candidate.tag === "button" && candidate.properties.class === "ghost-text" && candidate.parent?.properties.class === "find-more")
        if (!node) throw new Error(`No ${surface} control`)
        let prevented = false
        invoke(node, kind, { preventDefault() { prevented = true } })
        return prevented
      },
      dispose() { dispose(); Reflect.deleteProperty(globalThis, "__flywheelOptionPickerClient") },
    }
  })
}
