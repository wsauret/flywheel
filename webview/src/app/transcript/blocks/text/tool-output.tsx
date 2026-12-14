import { createEffect, createMemo, createSignal, on, Show, type JSX } from "solid-js"
import { renderCode } from "./markdown.js"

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
    <pre class={props.message ? "code message-text" : "code"} innerHTML={html()} onClick={previewClick(canExpand, toggle)} />
    <Show when={canExpand()}>
      <div class="omitted">
        <button class="hydrate" aria-expanded={full()} onClick={toggle}>
          {full() ? "Show less" : "Show all"}
        </button>
      </div>
    </Show>
  </>
}
