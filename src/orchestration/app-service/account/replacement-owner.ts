import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import type { SourceChange } from "../../../infra/update/distribution/source-snapshot.js"
import type { BuildFallbackTrigger } from "../../update/build-fallback.js"
import type { ProjectId } from "../../../infra/projects/project-records.js"
import type { AccountProjectRegistry } from "./account-project-registry.js"
import type { ProjectSlot } from "./account-service.js"
import { delaysReplacement, sameBlockers, type ReplacementBlocker, type ReplacementState } from "../executor/replacement-blockers.js"

const log = Log.create({ service: "replacement-owner" })

/** How long the owner waits before it asks the projects again on its own
 *  while a replacement is requested. The projects report their own changes,
 *  so this only covers a report that was lost with its channel. */
const REPOLL_MS = 5_000

export interface ReplacementOwnerDeps {
  /** Every blocker across every open project, as they stand now. */
  readonly blockers: () => Promise<readonly ReplacementBlocker[]>
  /** Begins the service's stop path. Called once, when nothing delays the
   *  replacement, after the `draining` state is published, so the stop of
   *  every executor hands its running commands over. */
  readonly retire: () => void
  readonly repollMs?: number
}

/** What asked for a replacement, and so what the successor is, recorded once
 *  with the request. A newer installed build names both builds. A dev
 *  service's checkout whose source differs from the snapshot the service
 *  runs from names both digests. A build whose project executors could not
 *  open names itself and the proved build its lane returns to. A person's
 *  restart names nothing more: its successor is whatever its lane starts
 *  next, which can be this same build (PI-INTERACTION-048). */
export type ReplacementTrigger =
  | { readonly kind: "newer build installed"; readonly ownBuild: string; readonly installedBuild: string }
  | { readonly kind: "service registration changed" }
  | { readonly kind: "restart requested" }
  | SourceChange
  | BuildFallbackTrigger

export interface ReplacementOwner {
  readonly state: ReplacementState
  /** Asks this service to make way for the successor `trigger` names, which
   *  the request's record states. Answers `busy` while any blocker remains
   *  and `retiring` once the drain has begun. When this call is the one that
   *  starts the drain, `beforeRetire` runs before the stop, so a cutover
   *  client hears the answer before the listener withdraws. */
  request(trigger: ReplacementTrigger, beforeRetire?: () => Promise<void>): Promise<"busy" | "retiring">
  /** A project reports that its blockers may have changed. Nothing is asked
   *  unless a replacement is requested. */
  refresh(): void
  subscribe(listener: (state: ReplacementState) => void): () => void
  dispose(): void
}

/** Every blocker of the account, read from every project slot: a project still opening is itself a blocker, an open one
 *  answers from its composition, and a closing or failed one holds nothing. */
export async function accountBlockers(
  slots: ReadonlyMap<ProjectId, ProjectSlot<{ readonly composition: { readonly blockers: () => Promise<readonly ReplacementBlocker[]> } }>>,
  registry: Pick<AccountProjectRegistry, "entry">,
): Promise<readonly ReplacementBlocker[]> {
  const reports = await Promise.all([...slots].map(async ([id, slot]): Promise<readonly ReplacementBlocker[]> => {
    if (slot.state === "opening") {
      const { root, label } = registry.entry(id)
      return [{ projectRoot: root, projectLabel: label, reason: "opening" }]
    }
    if (slot.state === "open") return slot.runtime.composition.blockers()
    return []
  }))
  return reports.flat()
}

export function createReplacementOwner(deps: ReplacementOwnerDeps): ReplacementOwner {
  let state: ReplacementState = { kind: "none" }
  const listeners = new Set<(state: ReplacementState) => void>()
  // Reads overlap when a request and a project report race. Each read takes
  // a ticket, and a result older than the last applied one is dropped rather
  // than publishing a stale list over a fresh one.
  let ticket = 0
  let applied = 0
  // The first read of a fresh request. `requested` is published only after
  // it, because a requested state with no blockers reads as a drain that has
  // begun.
  let opening: Promise<void> | undefined
  let refreshing: Promise<void> | undefined
  let refreshAgain = false
  let repoll: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  const publish = (next: ReplacementState): void => {
    state = next
    for (const listener of listeners) listener(next)
  }

  const clearRepoll = (): void => {
    clearTimeout(repoll)
    repoll = undefined
  }

  const armRepoll = (): void => {
    clearRepoll()
    if (disposed || state.kind !== "requested") return
    repoll = setTimeout(() => { repoll = undefined; refresh() }, deps.repollMs ?? REPOLL_MS)
    repoll.unref?.()
  }

  const readBlockers = async (): Promise<{ readonly ticket: number; readonly blockers: readonly ReplacementBlocker[] } | undefined> => {
    const mine = ++ticket
    try {
      return { ticket: mine, blockers: await deps.blockers() }
    } catch (error) {
      // A project that cannot answer is not idle. The next report or repoll asks again.
      log.warn("replacement blockers could not be read", { error: errorMessage(error) })
      return undefined
    }
  }

  /** Applies one fresh read to the request: when nothing delays the
   *  replacement the drain and the stop begin; else the delaying list is published when it changed. */
  const apply = async (blockers: readonly ReplacementBlocker[], beforeRetire?: () => Promise<void>): Promise<void> => {
    const delaying = blockers.filter(delaysReplacement)
    if (delaying.length === 0) {
      clearRepoll()
      if (state.kind === "draining") return
      log.info("replacement drain begins", { running: blockers.length })
      publish({ kind: "draining" })
      try {
        await beforeRetire?.()
      } finally {
        deps.retire()
      }
      return
    }
    if (state.kind !== "requested" || !sameBlockers(state.blockers, delaying)) {
      log.info("replacement held", { blockers: delaying.map((blocker) => ({ project: blocker.projectLabel, session: blocker.sessionId, reason: blocker.reason })) })
      publish({ kind: "requested", blockers: delaying })
    }
    armRepoll()
  }

  const aggregate = async (beforeRetire?: () => Promise<void>): Promise<void> => {
    if (state.kind !== "requested") return
    const read = await readBlockers()
    if (read === undefined) {
      armRepoll()
      return
    }
    if (read.ticket < applied || state.kind !== "requested") return
    applied = read.ticket
    await apply(read.blockers, beforeRetire)
  }

  const refresh = (): void => {
    if (state.kind !== "requested") return
    if (refreshing) {
      refreshAgain = true
      return
    }
    refreshing = aggregate().finally(() => {
      refreshing = undefined
      if (refreshAgain) {
        refreshAgain = false
        refresh()
      }
    })
  }

  // Read through a call so the answer is the state after the awaits above,
  // not the narrowing TypeScript keeps from before them.
  const answer = (): "busy" | "retiring" => state.kind === "draining" ? "retiring" : "busy"

  return {
    get state() { return state },
    async request(trigger, beforeRetire) {
      if (state.kind === "draining") return "retiring"
      if (state.kind === "requested") {
        await aggregate(beforeRetire)
      } else {
        opening ??= (async () => {
          log.info("replacement requested", { trigger: trigger.kind, ...trigger })
          const read = await readBlockers()
          if (read === undefined || state.kind !== "none") return
          applied = read.ticket
          await apply(read.blockers, beforeRetire)
        })().finally(() => { opening = undefined })
        await opening
      }
      return answer()
    },
    refresh,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    dispose() {
      disposed = true
      clearRepoll()
      listeners.clear()
    },
  }
}
