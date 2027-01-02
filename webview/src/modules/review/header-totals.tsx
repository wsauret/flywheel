import { createMemo, Index, Show } from "solid-js"
import { fileCount, lineCounts, REVIEW_SURFACE, totalsToReview, type ReviewTotals } from "../../../../src/protocol/modules/review/index.js"
import { useClient } from "../../app/client-context.js"
import { pageDomainReader } from "../../client/domains/module-domain-views.js"
import "./header-totals.css"

/** The whole button in words, because it shows no file count and a screen reader says neither the signs nor the colors. */
function sentence(totals: ReviewTotals): string {
  const { files, additions, deletions } = totals
  const lines = [
    ...(additions > 0 ? [`${additions} ${additions === 1 ? "line" : "lines"} added`] : []),
    ...(deletions > 0 ? [`${deletions} ${deletions === 1 ? "line" : "lines"} removed`] : []),
  ]
  return [`Review ${files} changed ${files === 1 ? "file" : "files"}`, ...lines].join(", ")
}

/** Says how much the open chat has to review, and opens Review (PI-INTERACTION-329). */
export function ReviewHeaderTotals() {
  const client = useClient()
  const totals = createMemo(() => totalsToReview(pageDomainReader(client.state)))
  return <Show when={totals()}>{shown =>
    <button type="button" class="review-totals" title={sentence(shown())} aria-label={sentence(shown())} onClick={() => client.openSurface(REVIEW_SURFACE)}>
      {/* Binary and mode changes have no lines to count. */}
      <Index each={lineCounts(shown())} fallback={<span>{fileCount(shown())}</span>}>{count => <span class={`review-totals-${count().tone}`}>{count().text}</span>}</Index>
    </button>
  }</Show>
}
