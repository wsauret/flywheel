import type { SessionRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeConnection } from "../../../../../src/protocol/client/runtime/connection.js"
import { createOpenSessionKeeper, type OpenSessionKeeper } from "../../../../../src/protocol/client/session/open-session-keeper.js"
import type { Residency } from "../../../../../src/protocol/client/session/residency.js"
import type { HeldSessionDetails } from "../../../../../src/protocol/client/session/held-session-details.js"
import { createSignal, untrack } from "solid-js"
import type { ComposerCheckpoint } from "../../input/input-reload-checkpoint.js"

interface TabResident {
  readonly transcript: { readonly view: { readonly visibleMessageCount: number } }
}

/** The ordered root chats open on this client, not the project's active chats. */
export interface SessionPlaces {
  /** Inactive input stays with the page, even after its tab or transcript leaves. */
  readonly drafts: Map<string, ComposerCheckpoint["active"]>
  ids(): readonly string[]
  move(id: string, step: -1 | 1): void
  /** Leaves the tab immediately. Only cleanup at rest can reject. */
  close(id: string): Promise<void>
}

/** What the page holds on the runtime for its awake resident sessions: the
 *  detail of each one and its parent chain, and the runner of each root chat
 *  that is a tab or that owns the shown session. A child can be open over a
 *  chat that does not own it, and its owner then serves it without a tab.
 *  A tab without an awake resident holds no runner. On an open lane a hidden resident stays awake, so a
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
  readonly places: SessionPlaces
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
   *  The shown session leaves through the page's navigation instead. */
  evictGone(): void
  dispose(): void
}

function moveTab(order: readonly string[], id: string, step: -1 | 1) {
  const index = order.indexOf(id)
  const adjacent = order[index + step]
  if (index < 0 || adjacent === undefined) return order
  return order.with(index, adjacent).with(index + step, id)
}

function desiredRoots(awake: readonly string[], open: readonly (string | undefined)[], rootOf: ResidentHolds["rootOf"]): Set<string> {
  const roots = new Set<string>()
  for (const id of awake) {
    const root = rootOf(id)
    if (root !== undefined && open.includes(root)) roots.add(root)
  }
  return roots
}

function reconcileHolds(served: Set<string>, roots: ReadonlySet<string>, keeper: Pick<OpenSessionKeeper, "open" | "close">): void {
  for (const root of roots) if (!served.has(root)) { served.add(root); keeper.open(root) }
  for (const root of served) if (!roots.has(root)) { served.delete(root); keeper.close(root) }
}

export function createResidentHolds(deps: {
  readonly initialPlaces?: readonly string[]
  readonly connection: Pick<RuntimeConnection, "dispatch" | "subscribe" | "onLane">
  readonly residents: Pick<Residency<TabResident>, "get" | "ids" | "awake" | "onAwakeChange" | "evict">
  readonly children: Pick<HeldSessionDetails, "root" | "lost" | "retainChains">
  /** The listed or held row of a session. */
  readonly rowOf: (sessionId: string) => SessionRow | undefined
  readonly listed: (sessionId: string) => boolean
  readonly known: (sessionId: string) => boolean
  readonly selected: () => string | undefined
  /** The chat that the pane's view is over, or undefined while it is unknown. */
  readonly chatInFront: () => string | undefined
  readonly show: (sessionId: string | undefined) => void
  /** True for the selection this page just created, which is its own root
   *  before its detail can say so. */
  readonly created: (sessionId: string) => boolean
  /** Answers once the shown transcript is current on the open lane. */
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
  const drafts = new Map<string, ComposerCheckpoint["active"]>()
  const [tabs, setTabs] = createSignal<readonly string[]>(deps.initialPlaces ?? [])
  /** Residents the catalog listed. A listed session the catalog drops was
   *  deleted, and the page must not open it again behind the person. */
  const listedOnce = new Set<string>()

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
    const selected = deps.selected()
    const focus = selected === undefined ? undefined : rootOf(selected)
    const front = deps.chatInFront()
    // A child outlives its deleted owner on this page until its own removal
    // arrives, and that owner gets no tab again.
    if (front !== undefined && (deps.listed(front) || deps.created(front))) setTabs(order => order.includes(front) ? order : [...order, front])
    reconcileHolds(served, desiredRoots(ids, [...untrack(tabs), focus], rootOf), keeper)
    keeper.focus(focus)
  }

  function evictGone(): void {
    const gone = new Set<string>()
    const selected = deps.selected()
    const awake = new Set(deps.residents.awake())
    for (const id of new Set([...deps.residents.ids(), ...untrack(tabs), ...drafts.keys()])) {
      if (deps.listed(id)) listedOnce.add(id)
      const unlisted = listedOnce.has(id) && !deps.listed(id)
      const detailGone = awake.has(id) && (deps.children.lost(id) !== undefined || !deps.known(id))
      if (id !== selected && (unlisted || detailGone)) {
        deps.residents.evict(id)
        gone.add(id)
      }
    }
    if (gone.size) {
      setTabs(order => order.filter(id => !gone.has(id)))
      for (const id of gone) {
        listedOnce.delete(id)
        drafts.delete(id)
      }
    }
  }

  // Navigation flushes the draft before this check. The runtime cannot
  // see that draft and a close would delete an otherwise empty chat.
  async function closeAtRest(id: string) {
    if (drafts.has(id) && !deps.residents.get(id)?.transcript.view.visibleMessageCount) return
    const result = await deps.connection.dispatch({ type: "session.close", sessionId: id, atRest: true })
    if (!result.ok) throw new Error(result.error)
  }

  const stopAwake = deps.residents.onAwakeChange(sync)

  return {
    places: {
      drafts,
      ids: tabs,
      move(id, step) {
        setTabs(order => moveTab(order, id, step))
      },
      async close(id) {
        const order = tabs()
        const index = order.indexOf(id)
        if (index < 0) return
        const selected = deps.selected()
        const front = deps.chatInFront()
        setTabs(order.filter(tab => tab !== id))
        if (front === id) deps.show(order[index + 1] ?? order[index - 1])
        // The chat that serves the view closed, so the view closes too, once
        // the chat that it returns to is known.
        else if (front !== undefined && selected !== undefined && rootOf(selected) === id) deps.show(front)
        sync()
        await closeAtRest(id)
      },
    },
    rootOf,
    sync,
    evictGone,
    dispose() {
      stopAwake()
      keeper.dispose()
    },
  }
}
