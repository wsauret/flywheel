import { createMemo, Index, Show } from "solid-js"
import { lineCounts, REVIEW_SURFACE, totalsToReview, type ReviewTotals } from "../../../../src/protocol/modules/review/index.js"
import { useClient } from "../../app/client-context.js"
import { Icon } from "../../app/controls/icons.js"
import { pageDomainReader } from "../../client/domains/module-domain-views.js"
import "./totals-row.css"

/** A plus and a minus beside a slash. */
const DIFF = "M5 2.5v6M2 5.5h6M2 13h6M13.5 2.5l-3 11"

/** The whole row in words, because a screen reader says neither the signs nor the colors. */
function sentence(totals: ReviewTotals): string {
  const { files, additions, deletions } = totals
  const lines = [
    ...(additions > 0 ? [`${additions} ${additions === 1 ? "line" : "lines"} added`] : []),
    ...(deletions > 0 ? [`${deletions} ${deletions === 1 ? "line" : "lines"} removed`] : []),
  ]
  return [`Review ${files} changed ${files === 1 ? "file" : "files"}`, ...lines].join(", ")
}

/** Says how much the open chat has to review, and opens Review (PI-INTERACTION-329). */
export function ReviewTotalsRow() {
  const client = useClient()
  const totals = createMemo(() => totalsToReview(pageDomainReader(client.state)))
  return <Show when={totals()}>{shown =>
    <button type="button" class="review-totals" aria-label={sentence(shown())} onClick={() => client.openSurface(REVIEW_SURFACE)}>
      <Icon path={DIFF} size={14} />
      <span class="review-totals-files">{shown().files}</span>
      <span class="review-totals-words">{`${shown().files === 1 ? "file" : "files"} changed`}</span>
      <Index each={lineCounts(shown())}>{count => <span class={`review-totals-${count().tone}`}>{count().text}</span>}</Index>
      <span class="review-totals-open">Review</span>
    </button>
  }</Show>
}
