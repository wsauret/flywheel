import { createEffect, createSignal, on, onCleanup, onMount, Show } from "solid-js"
import { personTextKey, type BlockDisclosure, type PersonMessage } from "../block-disclosure.js"
import "../../../../styles/person-text.css"

/** Clamps rendered lines, while the transcript owns the person's expansion choice. */
export function PersonText(props: { block: PersonMessage; sessionId: string; disclosure: BlockDisclosure }) {
  let text: HTMLDivElement | undefined
  const [overflowing, setOverflowing] = createSignal(false)
  const key = () => personTextKey(props.disclosure, props.sessionId, props.block)
  const expanded = () => props.disclosure.state(props.sessionId, key())().open
  const measure = () => {
    if (!text) return
    // oxlint-disable-next-line unicorn/prefer-number-coercion -- boundary: a computed CSS length carries a unit suffix that only parseFloat skips
    const lineHeight = Number.parseFloat(getComputedStyle(text).lineHeight)
    setOverflowing(text.scrollHeight > lineHeight * 8 + 1)
  }
  onMount(() => {
    measure()
    const observer = new ResizeObserver(measure)
    if (text) observer.observe(text)
    onCleanup(() => observer.disconnect())
  })
  createEffect(on(() => props.block.content, () => { if (text) measure() }))
  return <div class="person-text">
    <div ref={element => { text = element }} class="user-text" classList={{ "person-text-clipped": !expanded() }}>{props.block.content}</div>
    <Show when={overflowing()}>
      <button type="button" class="ghost-text person-text-toggle" aria-expanded={expanded()} onClick={() => props.disclosure.setOpen(props.sessionId, key(), !expanded())}>
        {expanded() ? "Show less" : "Show more"}
      </button>
    </Show>
  </div>
}
