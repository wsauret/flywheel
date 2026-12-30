import { hold, IDLE } from "../../../../../../src/protocol/runtime/reading.js"
import type { ResidentBody } from "../../../../../../src/protocol/client/chat/transcript/transcript-view.js"
import { ReadingView } from "../../../sheets/sheet.js"
import { type Accessor, createEffect, createMemo, createSignal, on, onCleanup, Show, untrack, type JSX } from "solid-js"
import { sameToolBody } from "../../../../../../src/protocol/client/chat/transcript/transcript-store-paging.js"
import type { FrontendToolEntry } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { renderCode } from "./markdown.js"
import { patchMarkup } from "../../../controls/markdown-dom.js"

/** Observe the browser's clipped viewport, including the transcript's scroll region. */
export function observeVisibility(element: Element, change: (visible: boolean) => void): void {
  const observer = new IntersectionObserver(entries => change(entries.some(entry => entry.isIntersecting)))
  observer.observe(element)
  onCleanup(() => observer.disconnect())
}

/** Load one omitted body when opened. A row that the reader did not open itself,
 *  such as a result under a shared read heading or a generated picture, waits
 *  until it enters view, unless Find needs that result. */
export function createToolHydration(owner: Accessor<FrontendToolEntry | undefined>, defer: Accessor<boolean>, hydrate: (id: string) => void) {
  const [visible, setVisible] = createSignal(false)
  const [retryable, setRetryable] = createSignal(false)
  const pending = createMemo(() => owner() && (visible() || !defer()) ? owner() : undefined, undefined, { equals: sameToolBody })
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  const request = () => {
    const entry = pending()
    if (!entry) return
    hydrate(entry.id)
    setRetryable(false)
    clearTimeout(retryTimer)
    // Restore the existing manual retry only if the body has not arrived.
    retryTimer = setTimeout(() => setRetryable(true), 4000)
  }
  createEffect(on(pending, entry => {
    if (entry) request()
    onCleanup(() => clearTimeout(retryTimer))
  }))
  const observe = (element: HTMLDivElement) => {
    // A streaming read may first report its omitted body after the row opens.
    createEffect(on(() => owner() !== undefined && defer() && !visible(), needed => {
      if (needed) observeVisibility(element, setVisible)
    }))
    onCleanup(() => setVisible(false))
  }
  return { observe, request, retryable: () => pending() !== undefined && retryable() }
}

/** A failed reread names the cause beside the retained output instead of offering two ways to retry it. */
export function ToolBodyNotice(props: {
  readonly body: ResidentBody | undefined
  readonly hydration: ReturnType<typeof createToolHydration>
  readonly omitted: { contentLines: number; invocationBytes: number }
  readonly imageCount: number
}) {
  return <>
    <Show when={props.body?.newer && props.body}>{(body) =>
      <ReadingView of={hold(IDLE, body().blockId, { kind: "ready", value: body(), newer: body().newer })}
        what="the full output" onRetry={props.hydration.request}>{() => null}</ReadingView>
    }</Show>
    <Show when={props.hydration.retryable() && props.body?.newer?.kind !== "failed"}>
      <div class="omitted">
        <Show when={props.omitted.contentLines > 0}><span>{props.omitted.contentLines} more output lines</span></Show>
        <Show when={props.omitted.invocationBytes > 0}><span>{props.omitted.invocationBytes} more bytes</span></Show>
        <Show when={props.imageCount > 0}><span>{props.imageCount} {props.imageCount === 1 ? "image" : "images"}</span></Show>
        <button class="hydrate" onClick={props.hydration.request}>Load the rest</button>
      </div>
    </Show>
  </>
}

/** Give selectable output the button's action without intercepting selection or nested controls. */
export function previewClick(canExpand: () => boolean, toggle: () => void): JSX.EventHandler<HTMLElement, MouseEvent> {
  return event => {
    if (!canExpand() || event.target.closest("a, button, input, select, textarea")) return
    if (event.currentTarget.ownerDocument.getSelection()?.isCollapsed === false) return
    toggle()
  }
}

/** Bound the work before syntax highlighting, even for a single long line. */
function toolTextPreview(text: string): string {
  const head = text.slice(0, 16_384).replace(/[\uD800-\uDBFF]$/u, "")
  const preview = head.split("\n", 20).join("\n")
  return text.length === preview.length + 1 && text.endsWith("\n") ? text : preview
}

/** A search hit can be beyond the preview of a saved note or a result. */
export function ToolText(props: {
  message?: boolean
  content: string
  filetype: string | undefined
  marked: boolean
}) {
  const [full, setFull] = createSignal(false)
  createEffect(on(() => props.marked, marked => {
    if (marked) setFull(true)
  }))
  const preview = createMemo(() => props.message ? props.content : toolTextPreview(props.content))
  const canExpand = () => preview().length < props.content.length
  const toggle = () => setFull(value => !value)
  const source = createMemo(() => full() ? props.content : preview())
  const language = createMemo(() => props.filetype)
  const html = createMemo(() => renderCode(source(), language()))
  return <>
    <pre class="code" innerHTML={untrack(html)} ref={element => patchMarkup(element, html)} onClick={previewClick(canExpand, toggle)} />
    <Show when={canExpand()}>
      <div class="omitted">
        <button class="hydrate" aria-expanded={full()} onClick={toggle}>
          {full() ? "Show less" : "Show all"}
        </button>
      </div>
    </Show>
  </>
}
