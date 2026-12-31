import type { SessionRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeConnection } from "../../../../../src/protocol/client/runtime/connection.js"
import { createOpenSessionKeeper, type OpenSessionKeeper } from "../../../../../src/protocol/client/session/open-session-keeper.js"
import type { Residency } from "../../../../../src/protocol/client/session/residency.js"
import type { HeldSessionDetails } from "../../../../../src/protocol/client/session/held-session-details.js"
import { isUntitledSession } from "../../../../../src/protocol/runtime/untitled-session.js"
import type { ComposerCheckpoint } from "../../input/input-reload-checkpoint.js"

/** The input that waits in the page's sessions and was not sent. */
export interface SessionDrafts {
  /** The input of the sessions that the composer does not show. It stays with
   *  the page, even after the transcript of its session leaves. */
  readonly inactive: Map<string, ComposerCheckpoint["active"]>
  /** Whether the runtime no longer has `sessionId`, which had no title.
   *  Another client can remove an unused session that holds a draft here, and
   *  the next new session then shows that draft. */
  readonly orphaned?: (sessionId: string) => boolean
  /** Whether the composer holds input now. Absent while no composer is
   *  mounted, when the page cannot tell what the person typed. */
  composing?: (() => boolean) | undefined
}

/** What the page holds on the runtime for its awake resident sessions: the
 *  detail of each one and its parent chain, and the runner of the root chat
 *  that owns it. On an open lane a hidden resident stays awake, so a
 *  return finds its runner warm. A lane break makes every hidden resident
 *  dormant, and a dormant resident holds nothing: the page asks for no
 *  runner and reads no detail on its behalf, so a chat that another client
 *  closed while the page could not hear it is not opened again behind the
 *  person. When a connection ends, the runtime keeps its holds for a grace,
 *  so a resident that the page shows again within the grace wakes, holds its
 *  root again, and finds the runner warm. A hidden root whose chat another
 *  client closes on an open lane stays closed while it is hidden, and opens
 *  again when the person shows it: its catalog row turns inactive, and the
 *  keeper activates a shown root whose runner ended. */
export interface ResidentHolds {
  readonly drafts: SessionDrafts
  /** The chat at the top of `sessionId`'s parent chain, or undefined while a
   *  link of the chain is unknown. */
  rootOf(sessionId: string): string | undefined
  /** Holds what the awake residents need and releases the rest. It runs
   *  on its own when residents go dormant or wake. */
  sync(): void
  /** Evicts the hidden residents the runtime no longer has: a session the
   *  catalog dropped, or an awake one whose held detail turned null or that
   *  nothing records. The caller syncs after it, which releases what they
   *  held. A dormant resident holds no detail, so only the catalog judges it
   *  until it wakes. A root that turns inactive stays: a recovery pauses every
   *  live chat and a close elsewhere looks the same in the catalog, so only a
   *  removal the runtime states drops what the page kept.
   *  A shown session leaves through its view's navigation instead. */
  evictGone(): void
  /** Records that the runtime no longer has `sessionId`, which this page never saw listed, so its draft is kept. */
  missing(sessionId: string): void
  /** Asks the runtime about each session that holds a draft and that this
   *  page never saw, and records the ones that it no longer has. A page
   *  restores such a draft, and its project can remove the empty session while
   *  no client shows it. The catalog cannot tell, because it never lists a
   *  subagent or a workflow agent. It asks once for each session. A read that
   *  fails leaves its draft held, and the next call asks again. */
  settleDrafts(): Promise<void>
  dispose(): void
}

function reconcileHolds(served: Set<string>, roots: ReadonlySet<string>, keeper: Pick<OpenSessionKeeper, "open" | "close">): void {
  for (const root of roots) if (!served.has(root)) { served.add(root); keeper.open(root) }
  for (const root of served) if (!roots.has(root)) { served.delete(root); keeper.close(root) }
}

export function createResidentHolds(deps: {
  readonly connection: Pick<RuntimeConnection, "query" | "dispatch" | "subscribe" | "onLane">
  readonly residents: Pick<Residency<unknown>, "ids" | "awake" | "onAwakeChange" | "evict">
  readonly children: Pick<HeldSessionDetails, "root" | "lost" | "retainChains">
  /** The listed or held row of a session. */
  readonly rowOf: (sessionId: string) => SessionRow | undefined
  readonly listed: (sessionId: string) => boolean
  readonly known: (sessionId: string) => boolean
  /** Whether a view shows the session. */
  readonly shows: (sessionId: string) => boolean
  /** The root chat of the center view, whose runner attaches first. */
  readonly focused: () => string | undefined
  /** True for a shown session this page just created, which is its own root
   *  before its detail can say so. */
  readonly created: (sessionId: string) => boolean
  /** Answers once every shown transcript is current on the open lane. */
  readonly focusReady: () => Promise<void>
  /** The passive details that visible child cards hold. Their rows stay
   *  current, but no runner of theirs is opened. */
  readonly passiveDetails: () => readonly string[]
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- diagnostic sink: callers pass any caught value or context record for logging
  readonly onDiagnostic?: (message: string, detail?: unknown) => void
}): ResidentHolds {
  const keeper = createOpenSessionKeeper({
    client: deps.connection,
    focusReady: deps.focusReady,
    ended: (id) => deps.rowOf(id)?.lifecycleState === "inactive",
    ...(deps.onDiagnostic === undefined ? {} : { onDiagnostic: deps.onDiagnostic }),
  })
  const served = new Set<string>()
  /** Residents the catalog listed, and whether each had no title when it last
   *  did. A listed session the catalog drops was deleted, and the page must
   *  not open it again behind the person. */
  const listedOnce = new Map<string, boolean>()
  const unlisted = (id: string): boolean => listedOnce.has(id) && !deps.listed(id)
  const orphaned = (id: string): boolean => listedOnce.get(id) === true && !deps.listed(id)
  const drafts: SessionDrafts = { inactive: new Map(), orphaned }

  function rootOf(id: string): string | undefined {
    return deps.children.root(id, deps.rowOf) ?? (deps.created(id) ? id : undefined)
  }

  /** A destination whose chain is still unknown adds no root, and the
   *  session the person left stays resident, so a tap on a child never
   *  releases its parent's runner to claim it again once the child's detail
   *  names it. New roots open before old ones close, so a runner that both
   *  sets share is never released. */
  function sync(): void {
    const ids = deps.residents.awake()
    deps.children.retainChains([...ids, ...deps.passiveDetails()])
    const focus = deps.focused()
    reconcileHolds(served, new Set(ids.flatMap((id) => rootOf(id) ?? [])), keeper)
    keeper.focus(focus)
  }

  function evictGone(): void {
    const awake = new Set(deps.residents.awake())
    for (const id of new Set([...deps.residents.ids(), ...drafts.inactive.keys()])) {
      if (deps.listed(id)) listedOnce.set(id, isUntitledSession(deps.rowOf(id)?.title ?? ""))
      const detailGone = awake.has(id) && (deps.children.lost(id) !== undefined || !deps.known(id))
      if (!deps.shows(id) && (unlisted(id) || detailGone)) {
        deps.residents.evict(id)
        if (!orphaned(id)) drafts.inactive.delete(id)
      }
    }
  }

  const missing = (id: string): void => { listedOnce.set(id, true) }

  /** The question about each unseen session with a draft, unless it failed. */
  const asked = new Map<string, Promise<void>>()
  const ask = (sessionId: string): Promise<void> => {
    const answer = asked.get(sessionId) ?? deps.connection.query({ type: "sessionDetail", sessionId }).then(({ view }) => {
      if (view === null) missing(sessionId)
    }, () => { asked.delete(sessionId) })
    asked.set(sessionId, answer)
    return answer
  }

  async function settleDrafts(): Promise<void> {
    await Promise.all([...drafts.inactive.keys()].filter((id) => !listedOnce.has(id) && !deps.known(id)).map(ask))
  }

  const stopAwake = deps.residents.onAwakeChange(sync)

  return {
    drafts,
    rootOf,
    sync,
    evictGone,
    missing,
    settleDrafts,
    dispose() {
      stopAwake()
      keeper.dispose()
    },
  }
}
