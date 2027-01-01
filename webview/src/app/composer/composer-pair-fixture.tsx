import { createRoot, createSignal, Show } from "solid-js"

import { createClientActions } from "../../client/actions.js"
import { createInputFocus } from "../../client/input/input-reload-dom.js"
import type { InputReloadCheckpoint } from "../../client/input/input-reload-checkpoint.js"
import type { FrontendQuestionBlock } from "../../client/questions/question-answer.js"
import { createPaintedFrame } from "../../client/reading/painted-frame.js"
import { createWorkspace } from "../../client/session/client-workspace.js"
import type { SessionView } from "../../client/session/session-state.js"
import { navigationConnection } from "../../client/session/navigation/session-navigation-fixture.js"
import { createElement, insert, MemoryElement, nodes, textContent, type FixtureEvent } from "../../test-support/render-ownership-host-fixture.js"
import { settle } from "../../test-support/session-connection-fixture.js"
import { ClientContext } from "../client-context.js"
import { fakeClient, fakeClientHost } from "../client-context-fixture.js"
import { PersistentPane } from "../screens/persistent-pane.js"
import { installComposerPage, pressPageKey } from "./composer-page-fixture.js"
import { Composer } from "./composer.js"
import { createPromptOwner } from "./prompt-owner.js"

/** A memory node as the page's element, which the memory host installs as `HTMLElement`. */
function elementOf(node: ReturnType<typeof createElement>): HTMLElement {
  if (!(node instanceof HTMLElement)) throw new TypeError("The memory node is not an HTMLElement")
  return node
}

/** Two real composers over one real workspace: the center on `center`, and one
 *  beside it on `beside`, whose view was opened from `chat`. The runtime lists
 *  `chat` and `other`, and `chat` owns `child`, which owns `nested`. A session
 *  that it creates has no title. `question` waits in `chat`, and `saved` is
 *  what an earlier page left. */
export async function mountComposerPair(options: { readonly center?: string; readonly beside?: string; readonly question?: FrontendQuestionBlock; readonly saved?: Pick<InputReloadCheckpoint, "composer" | "focus"> } = {}) {
  const page = installComposerPage()
  const elementTypes = ["HTMLElement", "HTMLTextAreaElement", "HTMLInputElement"].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const [name] of elementTypes) Object.defineProperty(globalThis, name, { configurable: true, value: MemoryElement })
  const runtime = navigationConnection({ rows: ["chat", "other"], tail: () => ({ blocks: [], hasBefore: false }), createdTitle: "New session" })
  const workspace = createWorkspace({ connection: runtime.connection, drafts: options.saved?.composer })
  const reports: string[] = []
  const answers: string[] = []
  const finds: string[] = []
  const center = workspace.openView({ initialSessionId: options.center ?? "chat" })
  const beside = workspace.openView({ name: "beside", initialSessionId: options.beside ?? "child", recordedWayBack: () => ["chat"] })
  await settle()
  const prompts = createPromptOwner()
  const root = createElement("root")
  const [besideOpen, setBesideOpen] = createSignal(true)
  const dispose = createRoot((disposeRoot) => {
    const mount = (view: SessionView, name: string, own: ReturnType<typeof createElement>) => {
      const frame = createPaintedFrame(view, () => {})
      const report = (_severity: "info" | "warning", message: string) => { reports.push(message) }
      const client = fakeClient({
        connection: runtime.connection, session: view, report,
        state: () => options.question !== undefined && frame().sessionId === "chat" ? { ...frame(), pendingQuestion: options.question } : frame(),
        actions: { ...createClientActions({ session: view, connection: runtime.connection, capabilities: {}, report, captureSurfaceOpener: () => () => {} }), answer: (toolUseId) => { answers.push(toolUseId) } },
        host: fakeClientHost(),
      })
      return <ClientContext.Provider value={client}>
        <PersistentPane active={true} takeover={undefined}><Composer register={(composer) => prompts.register({ composer, openFind: () => { finds.push(name) }, root: () => elementOf(own) })} /></PersistentPane>
      </ClientContext.Provider>
    }
    const centerRoot = createElement("center")
    const besideRoot = createElement("beside")
    insert(root, [centerRoot, besideRoot])
    insert(centerRoot, mount(center, "center", centerRoot))
    insert(besideRoot, <Show when={besideOpen()}>{mount(beside, "beside", besideRoot)}</Show>)
    return disposeRoot
  })
  await settle()
  const focus = createInputFocus(elementOf(root), options.saved?.focus)
  if (options.saved) focus.adopt()

  const composerIn = (place: string, view: SessionView) => {
    const all = () => { const own = root.children.find((node) => node.tag === place); return own ? nodes(own) : [] }
    const field = () => {
      const node = all().find((candidate) => candidate.tag === "textarea" && candidate.parent?.properties.class === "composer-field")
      if (!node) throw new Error(`No text box in ${place}`)
      return node
    }
    // The composer reads its textarea's value; the memory host keeps the bound value in `properties`.
    const box = field()
    Object.defineProperty(box, "value", { get: () => box.properties.value ?? "" })
    const call = (node: ReturnType<typeof createElement> | undefined, handler: string, event: FixtureEvent) => {
      const run = node?.properties[handler]
      if (typeof run !== "function") throw new TypeError(`No ${handler} in ${place}`)
      run(event)
    }
    return {
      view, field,
      text: () => field().properties.value,
      files: () => all().filter((node) => node.properties.class === "attachment-name").map(textContent),
      picked: () => all().filter((node) => node.properties["aria-checked"] === true).map((node) => nodes(node).filter((part) => part.properties.class === "question-choice-title").map(textContent).join("")),
      focusKeys: () => all().flatMap((node) => node.dataset.inputFocus ?? []),
      hasFocus: () => { const { activeElement } = root.ownerDocument; return activeElement !== null && all().includes(activeElement) },
      type: (text: string) => { call(field(), "onInput", { currentTarget: { value: text, selectionStart: text.length, style: {}, scrollHeight: 20 } }) },
      async attach(name: string) {
        call(all().find((node) => node.tag === "input" && node.properties.type === "file"), "onChange", { currentTarget: { files: [new File(["contents"], name, { type: "text/plain" })], value: name } })
        await settle()
      },
      pick: (label: string) => { call(all().find((node) => node.properties.class === "question-choice-row" && textContent(node).includes(label)), "onClick", {}) },
    }
  }
  return {
    center: composerIn("center", center), beside: composerIn("beside", beside),
    workspace, runtime, prompts, reports, answers, finds, settle,
    press: pressPageKey,
    /** Leaves the keyboard with the page body, as a click on plain content does. */
    blur: () => { root.ownerDocument.activeElement?.blur() },
    closeBeside: () => setBesideOpen(false),
    /** The runtime ends the child, and the page paints it. */
    async completeChild() {
      runtime.completes("child")
      await new Promise((resolve) => { setTimeout(resolve, 20) })
    },
    /** What the page would save for the next one, as its storage copies it. */
    save: (): Pick<InputReloadCheckpoint, "composer" | "focus"> => structuredClone({ composer: workspace.drafts.capture(center.sessionId), focus: focus.capture() }),
    dispose() {
      focus.dispose()
      dispose()
      workspace.dispose()
      for (const [name, descriptor] of elementTypes) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else Reflect.deleteProperty(globalThis, name)
      }
      page.restore()
    },
  }
}
