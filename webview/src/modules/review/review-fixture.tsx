import { createComponent, createRoot, createSignal } from "solid-js"

import { createElement, insert, nodes, textContent, withPointer } from "../../test-support/render-ownership-host-fixture.js"
import type { ReviewComment, ReviewFile, ReviewTotals, ReviewViewState } from "../../../../src/protocol/modules/review/index.js"
import { parsePatch } from "../../../../src/protocol/git/diff/patch.js"
import { ClientContext } from "../../app/client-context.js"
import { fakeClient, fakeClientActions, fakePanelSettings, fakeViewState } from "../../app/client-context-fixture.js"
import { fakeRuntimeConnection, type FakeConnectionScript } from "../../test-support/runtime-connection-fixture.js"
import { ReviewWorkspace } from "./workspace.js"
import { ReviewPane } from "./review-pane.js"
import { reviewWeb } from "./index.js"
import { ModulesBesideLocation } from "../../app/screens/module-strips.js"
import type { ModuleId } from "../../../../src/protocol/runtime/module-ids.js"

const ROW = 20
const HEADER = 40
const COMMENT = 120

const pixels = (style: unknown, name: string): number => {
  const value = new Map<string, unknown>(typeof style === "object" && style !== null ? Object.entries(style) : []).get(name)
  return typeof value === "string" ? Number(value.replace("px", "")) : 0
}

interface FileInput { path: string; patch: string; version?: string }
function asFile({ path, patch, version }: FileInput): ReviewFile {
  return { path, id: path, version: version ?? patch, additions: 1, deletions: 1, status: "modified", binary: false }
}

/** Mounts the review pane with one file in a viewport of 600 pixels. `layout` stands in for the browser's layout. */
export function mountReview(patch: string, pointer: "fine" | "coarse" = "fine") {
  const page = createRoot(dispose => {
    const root = createElement("root")
    const [files, setFiles] = createSignal<readonly FileInput[]>([{ path: "src/a.ts", patch }])
    const [others, setOthers] = createSignal<readonly FileInput[]>([])
    const all = () => [...files(), ...others()]
    const [comments, setComments] = createSignal<readonly ReviewComment[]>([])
    const saved: Pick<ReviewComment, "anchor" | "body">[] = []
    withPointer(pointer, () => {
      insert(root, createComponent(ReviewPane, {
        get files() { return files().map(asFile) },
        get others() { return others().map(asFile) },
        get comments() { return comments() },
        folders: [], openFolder() {},
        actions: {
          snapshot: "shown", repositoryId: "repo", writing: false, locked: false,
          outdated: () => false,
          load(file, _whole, accept) {
            accept({ ok: true, value: { text: all().find(f => f.path === file.path)!.patch, cut: false } })
            return () => {}
          },
          comment(action, done) {
            if (action.kind !== "add") throw new Error(action.kind)
            const { side, line, endLine, fileId: path, body } = action
            const rows = parsePatch(all().find(f => f.path === path)!.patch).rows
            const quote = rows.flatMap(row => row.kind === "line" && (row[side] ?? 0) >= line && (row[side] ?? 0) <= endLine ? [row.text] : [])
            const comment = { anchor: { path, side, line, endLine, quote }, body }
            saved.push(comment)
            setComments(before => [...before, { ...comment, id: action.id, revision: 1, repositoryId: "repo", resolved: false, sent: false }])
            done()
          },
        },
      }))
    })
    return { root, setFiles, setOthers, saved, dispose }
  })
  const { root } = page
  const withClass = (name: string) => nodes(root).filter(node => node.properties.class === name)
  const one = (name: string) => {
    const node = withClass(name)[0]
    if (!node) throw new Error(`Missing ${name}`)
    return node
  }
  const scroller = one("review-pane")
  const body = one("review-lines")
  scroller.clientHeight = 600
  const heightOf = (child: (typeof body.children)[number]) => child.properties.class === "review-under" ? COMMENT : ROW
  const bodyTop = () => HEADER - scroller.scrollTop
  const topOf = (child: (typeof body.children)[number]) => {
    let y = bodyTop()
    for (const each of body.children) {
      y += pixels(each.properties.style, "margin-top")
      if (each === child) return y
      y += heightOf(each)
    }
    return 0
  }
  Object.defineProperty(body.properties, "rectTop", { get: bodyTop })
  /** Gives new elements a place. A place answers for the page as it is when it is read, as a browser's does. */
  const layout = () => {
    for (const child of body.children) {
      child.properties.rectHeight = heightOf(child)
      Object.defineProperty(child.properties, "rectTop", { configurable: true, get: () => topOf(child) })
    }
  }
  const number = (side: "old" | "new", line: number) => {
    const button = withClass("review-number").find(node => node.tag === "button" && node.properties["data-side"] === side && textContent(node) === String(line))
    if (!button) throw new Error(`Line ${line} of the ${side} side is not mounted`)
    return button
  }
  const settle = async () => { layout(); await Promise.resolve(); layout() }
  const scrollTo = (top: number) => { scroller.scrollTop = top; layout(); scroller.dispatch("scroll"); layout() }
  scrollTo(0)
  return {
    saved: page.saved, settle, scrollTo, dispose: page.dispose,
    tree: () => textContent(one("review-list")),
    show: (files: readonly FileInput[], others: readonly FileInput[] = []) => { layout(); page.setFiles(files); page.setOthers(others) },
    treeRows: () => withClass("review-jump").map(node => [pixels(node.properties.style, "--depth"), textContent(node)]),
    row: (name: string) => withClass("review-jump").find(node => textContent(node) === name),
    diff: (path: string) => withClass("review-file").find(node => node.properties["aria-label"] === path),
    diffText: (path: string) => withClass("review-file").filter(node => node.properties["aria-label"] === path).map(textContent).join(""),
    search: (value: string) => {
      const onInput = nodes(root).find(node => node.tag === "input")?.properties.onInput
      if (typeof onInput !== "function") throw new TypeError("Missing file search")
      onInput({ currentTarget: { value } })
    },
    folded: () => one("review-scroll").properties.hidden,
    rows: () => body.children.filter(node => node.properties.class === "review-row").length,
    /** The height of the diff, mounted or not. */
    height: () => {
      layout()
      return body.children.reduce((sum, child) => sum + pixels(child.properties.style, "margin-top") + Number(child.properties.rectHeight), 0)
        + pixels(body.properties.style, "padding-bottom")
    },
    /** Where a line stands on the screen, and its element. */
    line: (side: "old" | "new", line: number) => {
      layout()
      const row = number(side, line).parent?.parent
      if (!row) throw new Error("A line number has no row")
      return { row, top: row.getBoundingClientRect().top }
    },
    choose: (side: "old" | "new", line: number, shiftKey = false) => {
      layout()
      const { onClick } = number(side, line).properties
      if (typeof onClick !== "function") throw new TypeError("A line number has no action")
      onClick({ shiftKey })
      layout()
    },
    selected: (side: "old" | "new") => withClass("review-row").filter(node => node.properties["data-selected"] === true)
      .map(row => Number(textContent(nodes(row).find(node => node.properties["data-side"] === side)!))),
    /** The form with its field and its place among the elements of the diff. */
    form: () => {
      const form = nodes(root).find(node => node.tag === "form")
      const field = nodes(root).find(node => node.tag === "textarea")
      if (!form || !field) return undefined
      return { form, field, after: form.parent?.previousSibling, focused: field.ownerDocument.activeElement === field }
    },
    type: (value: string) => {
      const field = nodes(root).find(node => node.tag === "textarea")
      const onInput = field?.properties.onInput
      if (typeof onInput !== "function") throw new TypeError("The form has no field")
      onInput({ currentTarget: { value } })
    },
    press: (label: string) => {
      const button = nodes(root).find(node => node.tag === "button" && (textContent(node) === label || node.properties["aria-label"] === label))
      if (!button) throw new Error(`Missing ${label}`)
      layout()
      button.click()
    },
    submit: () => {
      const onSubmit = nodes(root).find(node => node.tag === "form")?.properties.onSubmit
      if (typeof onSubmit !== "function") throw new TypeError("The form has no action")
      layout()
      onSubmit({ preventDefault() {} })
      layout()
    },
    card: () => nodes(root).find(node => node.tag === "article"),
    text: () => textContent(root),
    refresh: (next: string) => { layout(); page.setFiles([{ path: "src/a.ts", patch: next }]) },
  }
}

/** Mounts the slot beside the branch as the header does, with Review as its module. */
export function mountHeaderTotals() {
  return createRoot(dispose => {
    const root = createElement("root")
    const [state, setState] = createSignal(fakeViewState({ sessionId: "chat" }))
    const opened: string[] = []
    const client = fakeClient({ state, modules: [reviewWeb], openSurface: id => { opened.push(id) } })
    insert(root, <ClientContext.Provider value={client}><ModulesBesideLocation /></ClientContext.Provider>)
    return {
      dispose, opened,
      publish: (totals: ReviewTotals | null) => setState(old => ({ ...old, modules: { ...old.modules, review_totals: { totals } } })),
      enable: (moduleIds: readonly ModuleId[]) => setState(old => ({ ...old, settings: fakePanelSettings({ moduleIds }) })),
      button: () => nodes(root).find(node => node.tag === "button"),
      /** The button's words with the class of each. */
      words: () => nodes(root).filter(node => node.tag === "span").map(node => [node.properties.class, textContent(node)]),
    }
  })
}

/** Exercise the workspace through its shared runtime adapter, including the delayed patch queue. */
export function mountWorkspace(script: FakeConnectionScript, initial: ReviewViewState) {
  return createRoot(dispose => {
    const root = createElement("root")
    const [state, setState] = createSignal(fakeViewState({ sessionId: "chat" }))
    const publish = (view: ReviewViewState) => setState(old => ({ ...old, modules: { ...old.modules, review_view: view } }))
    publish(initial)
    const opened: { path: string; directory: string | undefined }[] = []
    const client = fakeClient({
      state, connection: fakeRuntimeConnection(script),
      actions: fakeClientActions({ canOpenFiles: true, openFile: (path, directory) => { opened.push({ path, directory }) } }),
    })
    let closed = false
    withPointer("coarse", () => insert(root, <ClientContext.Provider value={client}>
      <ReviewWorkspace place={{ docked: true, covered: false, onBack: undefined, onClose() { closed = true } }} />
    </ClientContext.Provider>))
    const settle = async () => { for (let n = 0; n < 20; n++) await Promise.resolve() }
    const byClass = (name: string) => nodes(root).filter(node => node.properties.class === name)
    const press = (label: string) => {
      const button = nodes(root).find(node => node.tag === "button" && (textContent(node) === label || node.properties["aria-label"] === label))
      if (!button || button.properties.disabled) throw new Error(`Unavailable: ${label}. ${textContent(root)}`)
      button.click()
    }
    return {
      settle, publish, opened, dispose, press, files: () => byClass("review-file"), field: () => nodes(root).find(node => node.tag === "textarea"), text: () => textContent(root),
      busy: (busy: boolean) => setState(old => ({ ...old, busy })),
      scroll() {
        const scroller = byClass("review-pane")[0]!
        scroller.clientHeight = 600
        scroller.dispatch("scroll")
      },
      escape() {
        const target = nodes(root).find(node => node.tag === "textarea")
        const event = {
          key: "Escape", defaultPrevented: false, stopped: false,
          preventDefault() { this.defaultPrevented = true },
          stopPropagation() { this.stopped = true },
        }
        for (let node = target; node && !event.stopped; node = node.parent ?? undefined) {
          const handler = node.properties.onKeyDown
          if (typeof handler === "function") handler(event)
        }
        return event.defaultPrevented && event.stopped && !closed
      },
      submit(value: string) {
        const input = nodes(root).find(node => node.tag === "textarea")?.properties.onInput
        const submit = nodes(root).find(node => node.tag === "form")?.properties.onSubmit
        if (typeof input !== "function" || typeof submit !== "function") throw new TypeError("Missing form")
        input({ currentTarget: { value } })
        submit({ preventDefault() {} })
      },
    }
  })
}
