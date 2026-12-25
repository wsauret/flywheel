import { Show } from "solid-js"

import { SHOW_CONTEXT_CONTENTS_LABEL, type ContextGaugeCopy } from "../../../../../src/protocol/client/chat/context-compaction.js"

const RING = 2 * Math.PI * 6

/** The classes of the context reading: its ring's color follows how full the context is. */
export function contextRingClass(copy: ContextGaugeCopy | undefined): string {
  const used = copy?.used ?? 0
  if (used >= 0.75) return "context-ring hot"
  return used >= 0.5 ? "context-ring warn" : "context-ring"
}

/** Context use toward the next compaction, as a ring with its percentage. A
 *  chat with nothing in context is `empty`, and without `copy` its use is unknown. */
export function ContextRing(props: { readonly copy: ContextGaugeCopy | undefined; readonly empty: boolean }) {
  return <>
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <circle class="ring-track" cx="8" cy="8" r="6" />
      <circle class="ring-fill" cx="8" cy="8" r="6" transform="rotate(-90 8 8)" stroke-dasharray={`${((props.copy?.used ?? 0) * RING).toFixed(2)} ${RING.toFixed(2)}`} />
    </svg>
    <Show when={!props.empty} fallback={<span class="reading-muted">0%</span>}>
      <span>{props.copy === undefined ? "…" : `${Math.round(props.copy.used * 100)}%`}</span>
    </Show>
  </>
}

/** Explains the context reading before it offers what the chat sends, while a module shows that, and compaction. */
export function ContextExplanation(props: { readonly copy: ContextGaugeCopy; readonly showContents: (() => void) | undefined; readonly compact: () => void }) {
  return (
    <div class="toolbar-popover" role="dialog" aria-label={props.copy.title}>
      <span>{props.copy.reading}</span>
      <span class="toolbar-popover-detail">{props.copy.detail}</span>
      <div class="toolbar-popover-actions">
        <Show when={props.showContents}>{(show) => <button class="secondary" onClick={() => show()()}>{SHOW_CONTEXT_CONTENTS_LABEL}</button>}</Show>
        <button class="primary" onClick={() => props.compact()}>Compact now</button>
      </div>
    </div>
  )
}
