import { brandTileSvg } from "../../src/protocol/client/host/brand.js"
import type { ClientSummary } from "../../src/protocol/client/host/host-contract.js"

/** What the tab says about the project at a glance: the session is working,
 *  the page has lost the runtime, or neither. */
type TabState = "idle" | "working" | "away"

const BADGE = { working: "#89d185", away: "#8b8b8b" }
const PRODUCT = "Flywheel"

function tabState(summary: Pick<ClientSummary, "health" | "busy">): TabState {
  // A connection that drops and heals earns nothing: only a runtime the client
  // has given up reaching for now marks the tab, and the mark lifts on its own.
  if (summary.health.kind === "faulted") return "away"
  return summary.busy ? "working" : "idle"
}

/** A browser tab title led by the number of chats that need the person,
 *  where a truncated tab still shows it. No number shows at zero
 *  (PI-LOCAL-003). The local page and the phone page both title their tab
 *  with it. */
export function needsYouTitle(needsYou: number, title: string): string {
  return needsYou > 0 ? `(${needsYou}) ${title}` : title
}

/** The tab's title: the session first, because a person with several project
 *  tabs open reads the session name, and the product last as the family name.
 *  A working session and a page that has lost the runtime say so up front,
 *  after the count of chats that need the person. */
function tabTitle(sessionTitle: string | undefined, state: TabState, needsYou: number): string {
  const parts = [sessionTitle, PRODUCT].filter((part) => part !== undefined && part.length > 0)
  if (state === "working") return needsYouTitle(needsYou, `Working · ${parts.join(" · ")}`)
  if (state === "away") return needsYouTitle(needsYou, `Runtime lost · ${parts.join(" · ")}`)
  return needsYouTitle(needsYou, parts.join(" · "))
}

/** The tab's icon: the brand tile, with a dot in the corner while the session
 *  works, greyed while the page has lost the runtime. Drawn at tab size so the
 *  badge stays a readable share of the icon. */
function faviconSvg(state: TabState): string {
  const tile = brandTileSvg(64, { corners: "rounded" })
  if (state === "idle") return tile
  const badge = state === "working"
    ? `<circle cx="52" cy="52" r="11" fill="${BADGE.working}" stroke="#1c1b19" stroke-width="4"/>`
    : `<rect width="64" height="64" fill="#1c1b19" fill-opacity="0.55"/><circle cx="52" cy="52" r="11" fill="${BADGE.away}" stroke="#1c1b19" stroke-width="4"/>`
  return tile.replace("</svg>", `${badge}</svg>`)
}

function faviconHref(state: TabState): string {
  return `data:image/svg+xml;utf8,${encodeURIComponent(faviconSvg(state))}`
}

/** A tab that navigates away can keep its page alive in the browser's
 *  back-forward cache with the socket open, and that socket holds the project
 *  open. The client lets its connection go when the page hides, through the
 *  host's `releaseOnPageHide` capability. Load the client again inside
 *  the same page when the browser shows it from that cache. */
export function reloadWhenRestoredFromCache(page: Pick<EventTarget, "addEventListener">, reload: () => void): void {
  page.addEventListener("pageshow", (event) => {
    if ("persisted" in event && event.persisted === true) reload()
  })
}

/** Paints the tab from one client summary: title and icon together, so the
 *  two never disagree about the session's state. */
export function applyTabIdentity(document: Document, summary: Pick<ClientSummary, "health" | "busy" | "sessionTitle" | "needsYou">): void {
  const state = tabState(summary)
  document.title = tabTitle(summary.sessionTitle, state, summary.needsYou ?? 0)
  document.querySelector<HTMLLinkElement>('link[rel="icon"]')?.setAttribute("href", faviconHref(state))
}
