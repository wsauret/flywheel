import type { ContextGaugeCopy } from "../../../../../src/protocol/client/chat/context-compaction.js"

const RING = 2 * Math.PI * 6

/** The classes of the context reading: its ring's color follows how full the context is. */
export function contextRingClass(copy: ContextGaugeCopy | undefined): string {
  const used = copy?.used ?? 0
  if (used >= 0.75) return "context-ring hot"
  return used >= 0.5 ? "context-ring warn" : "context-ring"
}

/** Context use toward the next compaction, as a ring with its percentage. */
export function ContextRing(props: { readonly copy: ContextGaugeCopy | undefined }) {
  return <>
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <circle class="ring-track" cx="8" cy="8" r="6" />
      <circle class="ring-fill" cx="8" cy="8" r="6" transform="rotate(-90 8 8)" stroke-dasharray={`${((props.copy?.used ?? 0) * RING).toFixed(2)} ${RING.toFixed(2)}`} />
    </svg>
    <span>{props.copy === undefined ? "…" : `${Math.round(props.copy.used * 100)}%`}</span>
  </>
}

/** Explains the context reading before it offers compaction. */
export function ContextExplanation(props: { readonly copy: ContextGaugeCopy; readonly compact: () => void }) {
  return (
    <div class="context-popover" role="dialog" aria-label="Context">
      <span class="context-popover-reading">{props.copy.reading}</span>
      <span class="context-popover-detail">{props.copy.detail}</span>
      <button class="primary" onClick={() => props.compact()}>Compact now</button>
    </div>
  )
}
