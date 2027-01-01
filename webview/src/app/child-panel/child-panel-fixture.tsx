import { createComponent, createRoot } from "solid-js"

import { runtimeQuery } from "../../../../tests/helpers/runtime-dispatch.js"
import { statusView } from "../../../../tests/helpers/runtime-views.js"
import type { FrontendEvent, FrontendOutputBlock } from "../../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeConnection } from "../../../../src/protocol/client/runtime/connection.js"
import type { BackgroundWorkRow } from "../../../../src/protocol/session/background-index-protocol-types.js"
import type { PendingQuestionView } from "../../../../src/protocol/session/question-protocol-types.js"
import { statusCursor } from "../../../../src/protocol/session/status-protocol-types.js"
import { blockIdentity } from "../../../../src/protocol/transcript/block-identity.js"
import { outputCursor } from "../../../../src/protocol/transcript/output-protocol-types.js"
import type { ClientCommand } from "../../../../src/protocol/client/host/host-contract.js"
import { createAddressFollower } from "../../../local/route.js"
import { createClientActions } from "../../client/actions.js"
import type { InputReloadCheckpoint } from "../../client/input/input-reload-checkpoint.js"
import { createInputFocus } from "../../client/input/input-reload-dom.js"
import { createReadingPlaces } from "../../client/reading/reading-place.js"
import { createWorkspace } from "../../client/session/client-workspace.js"
import { createHistoryPlaces } from "../../client/session/navigation/history-place.js"
import { navigationConnection } from "../../client/session/navigation/session-navigation-fixture.js"
import { WEB_MODULES } from "../../modules.js"
import { createElement, insert, nodes, textContent, type FixtureEvent } from "../../test-support/render-ownership-host-fixture.js"
import { App } from "../app.js"
import { pressPageKey } from "../composer/composer-page-fixture.js"
import { createPromptOwner } from "../composer/prompt-owner.js"
import { fakeClientHost } from "../client-context-fixture.js"
import { installAppPage, type TabHistory } from "../tests/app-readiness-fixture.js"
import { createChildPanel } from "./child-panel.js"

type Node = ReturnType<typeof createElement>

/** What one page leaves for the next one of its tab. */
export interface LeftPage {
  readonly checkpoint: Pick<InputReloadCheckpoint, "composer" | "focus" | "panels">
  readonly tab: TabHistory
}

const line = (child: string, persona: string, goal: string): FrontendOutputBlock => ({
  kind: "agentGroup", id: `line-${child}`, toolUseId: `call-${child}`, containerKind: "subagent", label: persona, description: goal,
  model: "test high", duration: 2000, status: "active", children: [], totalToolCount: 1, timestamp: 0, linkUri: `flywheel://session/${child}`,
})
const text = (id: string): FrontendOutputBlock => ({ kind: "text", id, content: id, timestamp: 0 })

/** `chat` starts `child` and `sibling`, and `child` starts `nested`. `other` starts none, and `fork` shows the line of `child`. */
const TRANSCRIPTS = new Map<string, readonly FrontendOutputBlock[]>(Object.entries({
  chat: [text("chat words"), line("child", "Explorer", "Review agent"), line("sibling", "General", "Sibling agent")],
  child: [text("child words"), line("nested", "Explorer", "Nested agent")],
  nested: [text("nested words")], sibling: [text("sibling words")], other: [text("other words")], fork: [line("child", "Explorer", "Review agent")],
}))
const agent = (id: string, status: BackgroundWorkRow["status"], parentRowId?: string): BackgroundWorkRow => ({
  id, kind: "subagent", title: `Agent ${id}`, startedAtMs: 0, cardToolUseId: `call-${parentRowId ?? id}`, status, target: { kind: "session", sessionId: id }, ...(parentRowId === undefined ? {} : { parentRowId }),
})

export const settle = async () => { for (let turn = 0; turn < 4; turn += 1) await new Promise<void>((resolve) => { setTimeout(resolve, 6) }) }

/** The real App over a real workspace, on a local page whose address follows the center's session. */
export async function mountChildPanel(options: { readonly open?: string; readonly paneWidth?: number; readonly left?: LeftPage; readonly question?: PendingQuestionView; readonly unreadable?: readonly string[] } = {}) {
  const page = installAppPage({ tab: options.left?.tab })
  const { history } = page
  const runtime = navigationConnection({ rows: ["chat", "other", "fork"], tail: (id) => ({ blocks: [...TRANSCRIPTS.get(id) ?? []], hasBefore: false }), ...(options.unreadable === undefined ? {} : { unreadable: options.unreadable }) })
  const listeners = new Set<(event: FrontendEvent) => void>()
  const connection: RuntimeConnection = {
    ...runtime.connection,
    query: runtimeQuery({
      sessionBackgroundWork: async ({ sessionId }) => ({ snapshotPosition: 0, rows: sessionId === "chat" ? [agent("child", "running"), agent("nested", "running", "child"), agent("sibling", "running")] : [] }),
      statusSnapshot: async () => ({ snapshotPosition: 0, views: [] }),
      questionSnapshot: async ({ sessionIds }) => ({ snapshotPosition: 0, views: sessionIds.map((sessionId) => ({ sessionId, view: sessionId === "chat" ? options.question ?? null : null })) }),
    }, runtime.connection.query),
    subscribe(listener) {
      const stop = runtime.connection.subscribe(listener)
      listeners.add(listener)
      return () => { stop(); listeners.delete(listener) }
    },
  }
  const emit = (event: FrontendEvent) => { for (const listener of listeners) listener(event) }
  const checkpoint = options.left?.checkpoint
  const workspace = createWorkspace({ connection, drafts: checkpoint?.composer })
  const places = createHistoryPlaces(history, undefined)
  const center = workspace.openView({ initialSessionId: checkpoint?.composer?.sessionId ?? options.open ?? "chat", recordedWayBack: places.recorded, reuseHistoryEntry: places.reuse })
  const prompts = createPromptOwner()
  const panel = createChildPanel({ center, prompts, history, page: window, saved: checkpoint?.panels })
  const reports: string[] = []
  let command: (command: ClientCommand) => void = () => {}
  const address = createAddressFollower({ history, location: { get pathname() { return page.pathname() } } })
  const onPop = () => { const sessionId = address.popped(); if (sessionId !== undefined) command({ type: "selectSession", sessionId }) }
  window.addEventListener("popstate", onPop)
  const report = (_severity: "info" | "warning", message: string) => { reports.push(message) }
  const reportListeners = new Set<typeof report>()
  const dispose = createRoot((disposeRoot) => {
    insert(page.root, createComponent(App, {
      exit() {}, prompts, panel, session: center, connection,
      actions: createClientActions({ session: center, connection, capabilities: {}, report: (severity, message) => { for (const listener of reportListeners) listener(severity, message) }, captureSurfaceOpener: () => () => {} }),
      readingPlaces: createReadingPlaces({ tab: undefined, shared: undefined }),
      host: fakeClientHost({ onSummary: (summary) => { if (summary.ready) address.follow(summary.sessionId) } }),
      onCommand: (listener) => { command = listener; return () => {} },
      onReport: (listener) => { reportListeners.add(listener); return () => { reportListeners.delete(listener) } },
      onCaptureSurfaceOpener: () => () => {},
      modules: WEB_MODULES,
    }))
    return disposeRoot
  })
  if (!(page.root instanceof HTMLElement)) throw new TypeError("The memory root is not the page's HTMLElement")
  const focus = createInputFocus(page.root, checkpoint?.focus)
  // The memory page reports no mutation, so the focus is looked for as soon as the panel stands there.
  let adopted = checkpoint === undefined
  const follow = () => {
    panel.follow()
    if (adopted || !nodes(page.root).some((node) => String(node.properties.class).includes("child-pane"))) return
    adopted = true
    focus.adopt()
  }
  follow()
  center.onChange(() => { places.keep(center); follow() })
  await settle()
  page.layout(options.paneWidth ?? 1000)
  await settle()

  const classed = (name: string, root: Node = page.root) => nodes(root).filter((node) => String(node.properties.class).split(" ").includes(name))
  const surface = () => classed("child-pane")[0]
  const place = (root: () => Node | undefined) => {
    const all = () => { const node = root(); return node ? nodes(node) : [] }
    const box = () => all().find((node) => node.tag === "textarea" && node.parent?.properties.class === "composer-field")
    return {
      root, box,
      scroller: () => all().find((node) => String(node.properties.class) === "transcript"),
      rows: () => all().filter((node) => node.properties.class === "row"),
      words: () => { const node = root(); return node ? textContent(node) : "" },
      draft: () => box()?.properties.value,
      prompted: () => { const field = box()?.parent; return field !== undefined && field !== null && JSON.stringify(field.properties.style)?.includes("none") !== true },
      type(words: string) {
        const input = box()?.properties.onInput
        if (typeof input !== "function") throw new TypeError("No text box")
        input({ currentTarget: { value: words, selectionStart: words.length, style: {}, scrollHeight: 20 } })
      },
      /** Presses the line of the agent whose goal is `goal`, which takes the focus first, as in most browsers. */
      async openLine(goal: string) {
        const button = all().find((node) => node.properties.class === "agent-line-open" && textContent(node).includes(goal))
        if (!button) throw new Error(`No line for ${goal}`)
        button.focus()
        button.click()
        await settle()
        return button
      },
    }
  }
  const positions = new Map<string, number>()
  const publish = (event: (position: number) => FrontendEvent, key: string) => {
    const position = (positions.get(key) ?? 0) + 1
    positions.set(key, position)
    emit(event(position))
  }
  return {
    ...page, workspace, center, panel, prompts, reports, runtime, settle,
    middle: place(() => classed("pane").find((node) => node !== surface())),
    side: place(surface),
    /** What the line under the frame's title says of the child. */
    head: () => { const root = surface(); return root && classed("agent-facts", root).map(textContent)[0] },
    title: () => classed("child-panel-title").map(textContent)[0],
    frame: () => surface()?.closest(".sheet") ?? undefined,
    docked: () => surface()?.closest(".workspace-panel") !== null && surface() !== undefined,
    list: () => classed("agents-tabs")[0]?.closest(".sheet") ?? undefined,
    listInFront: () => { const list = classed("agents-tabs")[0]; return list !== undefined && list.parent?.parent?.parent?.properties["data-suspended"] !== true },
    marked: () => classed("agent-line-open").filter((node) => node.properties["aria-current"] === true).map((node) => textContent(node)),
    focused: () => page.root.ownerDocument.activeElement,
    /** The row of a session in the list beside the page. */
    sessionRow: (sessionId: string) => classed("session-row").find((node) => node.dataset.session === sessionId),
    async press(label: string, root: Node | undefined = page.root) {
      const button = root && nodes(root).find((node) => node.tag === "button" && node.properties["aria-label"] === label)
      if (!button) throw new Error(`No ${label} button`)
      button.click()
      await settle()
    },
    /** Opens the agents list and presses the row that names `title`. */
    async openFromList(title: string) {
      command({ type: "openSheet", sheet: "background" })
      await settle()
      const row = page.elements().find((node) => node.properties.class === "agent-row-open" && textContent(node).includes(title))
      if (!row) throw new Error(`No row for ${title}`)
      row.click()
      await settle()
    },
    blur: () => { page.root.ownerDocument.activeElement?.blur() },
    /** Presses a key that no control has. */
    pressPageKey(key: string) {
      // The memory host keeps a text box's value in its properties.
      for (const node of page.elements()) if (node.tag === "textarea") Object.defineProperty(node, "value", { configurable: true, get: () => node.properties.value ?? "" })
      pressPageKey(key)
    },
    async go(delta: number) { history.go(delta); await settle() },
    async select(sessionId: string) { command({ type: "selectSession", sessionId }); await settle() },
    async command(value: ClientCommand) { command(value); await settle() },
    /** Sends a key to `node` and to each ancestor that hears it, until one stops it. */
    async keyAt(node: Node, key: string) {
      const stopped = new Set<string>()
      const event: FixtureEvent = { key, target: node, currentTarget: node, defaultPrevented: false, preventDefault() { Object.assign(event, { defaultPrevented: true }) }, stopPropagation() { stopped.add(key) } }
      for (let at: Node | null | undefined = node; at && stopped.size === 0; at = at.parent) {
        const handler = at.properties.onKeyDown
        if (typeof handler === "function") handler(Object.assign(event, { currentTarget: at }))
      }
      await settle()
    },
    async append(sessionId: string, id: string) {
      const blocks = TRANSCRIPTS.get(sessionId)?.length ?? 0
      const block = text(id)
      publish((position) => ({ type: "patch", patch: { cursor: outputCursor(sessionId), position, prevPosition: position - 1,
        payload: { kind: "output.delta", delta: { visibleMessageCount: blocks + position, blocks: [{ kind: "insert", index: blocks + position - 1, blockId: blockIdentity(block), block }] } } } }), `output ${sessionId}`)
      await settle()
    },
    async works(sessionId: string) {
      publish((position) => ({ type: "patch", patch: { cursor: statusCursor(sessionId), position, prevPosition: position - 1, payload: { kind: "status.updated", status: statusView("thinking") } } }), `status ${sessionId}`)
      await settle()
    },
    leave: (): LeftPage => ({
      checkpoint: structuredClone({ composer: workspace.drafts.capture(center.sessionId), focus: focus.capture(), panels: panel.capture() }),
      tab: page.tab(),
    }),
    dispose() {
      focus.dispose()
      dispose()
      panel.dispose()
      workspace.dispose()
      page.restore()
    },
  }
}
