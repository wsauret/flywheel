/** @jsxImportSource @opentui/solid */
import { TextareaRenderable } from "@opentui/core"
import { useKeyboard, useRenderer } from "@opentui/solid"
import type { ReviewModel } from "../../../../../src/tui/modules/review/model.js"
import type { ReviewHost } from "../../../../../src/tui/modules/review/state.js"
import { createReviewClient, type ReviewTransport } from "../../../../../src/protocol/modules/review/client.js"
import type { ReviewAction, ReviewFile as ListedFile, ReviewFrame, ReviewComment } from "../../../../../src/protocol/modules/review/index.js"

type ReviewFile = ListedFile & { patch: string }
const listed = ({ patch: _patch, ...metadata }: ReviewFile): ListedFile => metadata
export const frame = (files: readonly ReviewFile[], scope: ReviewFrame["scope"] = "all", others: readonly ReviewFile[] = []): ReviewFrame => ({
  scope, snapshot: "shown", checkpoint: 1, warnings: [], repositories: [{ id: "repo", label: "app", files: files.map(listed), folders: [], others: others.map(listed), cut: false }],
})
const { testRender } = await import("../../../../helpers/tui-render.js")
const { useTerminalSize } = await import("../../../../../src/tui/context/terminal-size.js")
const { ThemeProvider, useTheme } = await import("../../../../../src/tui/context/theme.js")
const { createReviewModel } = await import("../../../../../src/tui/modules/review/model.js")
const { ReviewView } = await import("../../../../../src/tui/modules/review/view/index.js")

export const file = (path: string, patch: readonly string[], more: Partial<ReviewFile> = {}): ReviewFile => ({
  id: path, version: patch.join("\n"), path, status: "modified", binary: false, patch: `${patch.join("\n")}\n`,
  additions: patch.filter((line) => line.startsWith("+")).length, deletions: patch.filter((line) => line.startsWith("-")).length, ...more,
})
export const added = (path: string, count: number): ReviewFile =>
  file(path, [`@@ -0,0 +1,${count} @@`, ...Array.from({ length: count }, (_, index) => `+const v${index + 1} = 0`)], { status: "added" })

export const EDITED = file("src/width.ts", [
  "@@ -10,7 +10,8 @@ export function width()",
  " const ten = 10",
  " const eleven = 11",
  "-const twelve = 'old twelve'",
  "-const thirteen = 'old thirteen'",
  "+const twelve = 'new twelve'",
  "+const thirteen = 'new thirteen'",
  "+const fourteen = 'new fourteen'",
  " const fifteen = 15",
  " const sixteen = 16",
  " const seventeen = 17",
  "@@ -120,2 +121,2 @@ function far()",
  "-const far = 1",
  "+const far = 2",
  " const end = 0",
])
/** Every line of the edited file, as Git gives it for the whole file. */
export const WHOLE = ["@@ -1,121 +1,122 @@",
  ...Array.from({ length: 9 }, (_, index) => ` const before${index + 1} = 0`), ...EDITED.patch.split("\n").slice(1, 11),
  ...Array.from({ length: 103 }, (_, index) => ` const hidden${index + 18} = 0`), "-const far = 1", "+const far = 2", " const end = 0"].join("\n")

interface Options {
  width?: number
  height?: number
  mode?: "dark" | "light"
  reads?: { outdated?: boolean; files?(): Promise<readonly ReviewFile[]>; wholePatch?(): Promise<string> }
  transport?: Partial<ReviewTransport>
  atRest?: ReviewHost["atRest"]
  view?: ReviewHost["view"]
}

export async function open(first: readonly ReviewFile[], { width = 100, height = 40, mode = "dark", reads = {}, transport = {}, atRest, view }: Options = {}) {
  let model: ReviewModel | undefined
  let colors: ReturnType<typeof useTheme>["theme"] | undefined
  let renderer: ReturnType<typeof useRenderer> | undefined
  let closed = 0
  const copied: string[] = []
  const actions: ReviewAction[] = []
  const patches: string[] = []
  let initial = true
  let files = first
  let revision = 0
  let comments: readonly ReviewComment[] = []
  const Surface = () => {
    colors = useTheme().theme
    renderer = useRenderer()
    const opened = createReviewModel({
      sessionId: "chat", terminal: useTerminalSize(), atRest: atRest ?? (() => true), view: view ?? (() => null),
      connect: changed => {
        const client = createReviewClient({
          files: async ({ scope }) => {
            files = initial ? first : await reads.files?.() ?? first
            initial = false
            return { ok: true, value: { ...frame(files, scope), outdated: reads.outdated ? comments.map(comment => comment.id) : [] } }
          },
          cancel: async () => {},
          folder: async () => ({ ok: true, value: { files: [], cut: false } }),
          patch: async () => { throw new Error("unexpected delayed patch") },
          comment: async ({ action }) => {
            actions.push(action)
            const anchor = model?.target()?.anchor
            if (action.kind === "add" && anchor) comments = [...comments, {
              id: action.id, repositoryId: action.repositoryId, anchor, body: action.body, revision: revision + 1, sent: false, resolved: false,
            }]
            if (action.kind === "remove") comments = comments.filter(comment => comment.id !== action.id)
            return { ok: true, value: { comments, revision: ++revision, checkpoint: null } }
          },
          finish: async () => ({ ok: true, value: { comments, revision: ++revision, checkpoint: 1 } }),
          send: async () => ({ ok: true, value: { comments: comments.map(comment => ({ ...comment, sent: true })), revision: ++revision, checkpoint: null } }),
          ...transport,
        }, changed)
        // Exercise the live reading and mutation client without delaying each OpenTUI frame by the viewport timer.
        return { ...client, patch: async (repositoryId, fileId, whole = false) => {
          patches.push(fileId)
          if (transport.patch) return transport.patch({ repositoryId, fileId, whole, sessionId: "chat", snapshot: "shown", requestId: "patch" })
          return { ok: true, value: { text: whole ? await reads.wholePatch?.() ?? WHOLE : files.find(item => item.id === fileId)?.patch ?? "", cut: false } }
        } }
      },
      copy: async (text) => { copied.push(text); return "Code copied" }, close: () => { closed++ },
    })
    model = opened
    useKeyboard((event) => { opened.key(event) })
    return <ReviewView model={opened} />
  }
  const surface = await testRender(() => <ThemeProvider mode={mode}><Surface /></ThemeProvider>, { width, height })
  await surface.renderOnce()
  if (!model || !colors || !renderer) throw new Error("Review did not mount")
  const lines = () => surface.captureCharFrame().split("\n")
  const press = async (...keys: readonly string[]) => {
    for (const key of keys) {
      if (key === "down" || key === "up") surface.mockInput.pressArrow(key)
      else if (key === "shift+down" || key === "shift+up") surface.mockInput.pressArrow(key === "shift+down" ? "down" : "up", { shift: true })
      else if (key === "enter") surface.mockInput.pressEnter()
      else if (key === "tab") surface.mockInput.pressTab()
      else if (key === "esc") model?.key({ name: "escape" })
      else surface.mockInput.pressKey(key)
      // An action that reads Git ends in a later turn of the loop.
      await Bun.sleep(0)
      await surface.renderOnce()
    }
  }
  const at = (text: string) => {
    const y = lines().findIndex((line) => line.includes(text))
    return { x: lines()[y]?.indexOf(text) ?? -1, y }
  }
  return {
    ...surface, model, colors, actions, patches, press, lines, at, copied, closed: () => closed,
    text: () => surface.captureCharFrame(),
    editor: () => { const focused = renderer?.currentFocusedRenderable; return focused instanceof TextareaRenderable ? focused : undefined },
    type: async (text: string) => { await surface.mockInput.typeText(text); await surface.renderOnce() },
    drag: async (from: { x: number; y: number }, to: { x: number; y: number }) => { await surface.mockMouse.drag(from.x, from.y, to.x, to.y); await Bun.sleep(0); await surface.renderOnce() },
    click: async ({ x, y }: { x: number; y: number }) => { await surface.mockMouse.click(x, y); await Bun.sleep(0); await surface.renderOnce() },
    scroll: async (direction: "up" | "down", turns = 1) => { for (let turn = 0; turn < turns; turn++) await surface.mockMouse.scroll(60, 10, direction); await surface.renderOnce() },
    [Symbol.dispose]: () => surface.renderer.destroy(),
  }
}
