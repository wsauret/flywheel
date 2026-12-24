import { randomUUID } from "node:crypto"
import { existsSync, watch as watchDirectory } from "node:fs"
import { basename, dirname } from "node:path"

import { canonicalPathWithMissingTail } from "../../../infra/platform/files/canonical-path.js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import type { ServeLane } from "../../../infra/platform/cli-subprocess.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { createEventProjection, parseProjectionFact } from "../../../infra/substrate/projection/event-projection.js"
import { asAsyncEventReadSurface, type InFlightRecord, type StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { accountEventStoreDbFile } from "../../../infra/platform/files/paths.js"
import { heldProjection } from "../../../infra/substrate/projection/projection-registry.js"
import { createRuntimeEventStore } from "../../../infra/substrate/store/sqlite-event-store.js"
import { parseAccountProjectFact } from "./account-project-facts.js"
import type { ProfileStateStore } from "../executor/execution/module-service-host.js"

const AGGREGATE_ID = "account-project-registry"
const FACT_TYPE = "account.project.registration.updated"
const HANDOFF_IN_FLIGHT_KIND = "account.replacement_handoff"
const CAPACITY_WAKE_IN_FLIGHT_KIND = "account.capacity_wake"
/** A client that reconnects this soon after the project's last recorded use
 *  goes on with that use. */
const SAME_USE_MS = 60_000

const log = Log.create({ service: "account-project-registry" })

/** What a build before 2026-12-21 left its successor at a planned
 *  replacement: the projects that the successor opens again, and those that
 *  the phone held awake. Its predecessor rewrites it until it has closed
 *  each project. Compatibility: last written by v0.1.7. */
export interface ReleasedHandoff {
  readonly handoffId: string
  readonly predecessorPid: number
  readonly projectRoots: readonly string[]
  readonly phoneAwakeRoots: readonly string[]
}

interface AccountProject {
  readonly id: string
  readonly projectRoot: string
  readonly label: string
  /** When a client last attached to the project. The newest one names the
   *  project that a terminal opens from the account home (PI-INTERACTION-069). */
  readonly lastAttachedAt: number
}

export interface AccountProjectRegistry {
  list(): Promise<readonly AccountProject[]>
  record(input: { readonly projectRoot: string; readonly label: string; readonly lastAttachedAt?: number }): Promise<AccountProject>
  /** Makes the project known. One that is known already keeps its last use,
   *  because the service also opens projects that no client asked for. */
  register(projectRoot: string): Promise<void>
  /** Records that a client attached to the project. Writes nothing within a
   *  minute of the last recorded use, and nothing for a project that is not
   *  known: a project that was forgotten while it is open stays forgotten
   *  until it opens again. */
  recordUse(projectRoot: string): Promise<void>
  forget(projectRoot: string): Promise<void>
  watch(listener: (projects: readonly AccountProject[]) => void): () => void
  /** The account store, which keeps the state of auth profiles for every
   *  project this account serves (ARCH-RUNTIME-052). It lives as long as
   *  the registry. */
  readonly profileStore: ProfileStateStore
  dispose(): Promise<void>
}

/** The handoff rows of builds before 2026-12-21, which nothing writes any
 *  more. Compatibility: last written by v0.1.7. */
export interface ReleasedHandoffStore {
  /** The rows of `lane`. One that this release cannot read is reported and
   *  left in place. */
  releasedHandoffs(lane: ServeLane): readonly ReleasedHandoff[]
  retireReleasedHandoff(lane: ServeLane, handoffId: string): Promise<void>
}

/** The time the account opens a project to continue its capacity waits
 *  (ARCH-SESSIONS-039): the earliest continue time its executor last
 *  reported. In-flight state, not history: rewritten at each report and
 *  retired when the project reports none. */
interface CapacityWake {
  readonly projectRoot: string
  readonly at: number
}

/** The account store's capacity wake rows, one per project of a lane,
 *  which only the serving process reads and writes. */
export interface CapacityWakeStore {
  /** The wakes the lane holds. A row of a shape this release cannot read is
   *  reported and left in place. */
  capacityWakes(lane: ServeLane): readonly CapacityWake[]
  /** Records the project's wake, or retires it for null. */
  recordCapacityWake(lane: ServeLane, projectRoot: string, at: number | null): Promise<void>
}

interface AccountProjectRegistryOptions {
  readonly userDataRoot: string
  readonly now?: () => number
}

type Registration =
  | { readonly status: "known"; readonly project: AccountProject }
  | { readonly status: "forgotten"; readonly id: string; readonly projectRoot: string }

interface RegistryState {
  readonly registrations: ReadonlyMap<string, Registration>
}

/** Owns the account-scoped project fact writer and its cross-process replay projection. */
export function createAccountProjectRegistry(options: AccountProjectRegistryOptions): AccountProjectRegistry & ReleasedHandoffStore & CapacityWakeStore {
  const store = createRuntimeEventStore(accountEventStoreDbFile(options.userDataRoot))
  const reader = asAsyncEventReadSurface(store)
  const now = options.now ?? Date.now
  const projection = heldProjection(reader, "account-project-registration", () => createEventProjection(reader, {
    name: "account-project-registry",
    aggregateId: AGGREGATE_ID,
    factTypes: [FACT_TYPE],
    initialState: (): RegistryState => ({ registrations: new Map() }),
    reduce: reduceRegistration,
  }))
  const watchers = new Set<(projects: readonly AccountProject[]) => void>()
  let disposed = false
  let refreshPending: ReturnType<typeof setTimeout> | undefined

  const current = (): readonly AccountProject[] =>
    [...projection.getState().registrations.values()]
      .filter((registration): registration is Extract<Registration, { status: "known" }> => registration.status === "known")
      .map((registration) => registration.project)

  const publish = (): void => {
    const projects = current()
    for (const watcher of watchers) watcher(projects)
  }

  const replay = async (): Promise<void> => {
    const previous = projection.getPosition()
    await projection.replay()
    if (projection.getPosition() !== previous) publish()
  }

  const unsubscribe = store.onStored((events) => {
    const previous = projection.getPosition()
    void projection.apply(events).then(() => {
      if (projection.getPosition() !== previous) publish()
    })
  })
  const dbFile = accountEventStoreDbFile(options.userDataRoot)
  const fileWatcher = watchDirectory(dirname(dbFile), (_event, file) => {
    if (file !== null && !String(file).startsWith("flywheel.sqlite")) return
    if (refreshPending) clearTimeout(refreshPending)
    refreshPending = setTimeout(() => {
      refreshPending = undefined
      // A refresh the directory watch starts has no caller to answer, so its
      // failure is logged here. The store can be unreadable because its
      // directory is gone, such as a harness home that another run removed:
      // the service then retires on its build tick, and a later read fails
      // to its own caller.
      if (!disposed) void replay().catch((error: unknown) => {
        log.warn("the account project registry could not refresh from its store", { error: errorMessage(error) })
      })
    }, 25)
    refreshPending.unref?.()
  })
  fileWatcher.on("error", () => {})
  fileWatcher.unref()

  async function append(payload: RegistrationPayload): Promise<void> {
    for (;;) {
      await replay()
      const result = await store.appendGuarded({
          aggregateId: AGGREGATE_ID,
          type: FACT_TYPE,
          version: 1,
          timestamp: now(),
          actor: "system",
          sessionId: "account",
          payload,
          expectedSeq: store.aggregateSeq(AGGREGATE_ID) + 1,
      })
      if (result.kind === "stored") return
    }
  }

  async function knownProject(projectRoot: string): Promise<AccountProject | undefined> {
    await replay()
    const registration = projection.getState().registrations.get(canonicalPathWithMissingTail(projectRoot))
    return registration?.status === "known" ? registration.project : undefined
  }

  async function forget(projectRoot: string): Promise<void> {
    const project = await knownProject(projectRoot)
    if (project === undefined) return
    await append({ status: "forgotten", projectRoot: project.projectRoot, id: project.id })
    store.pruneSupersededKeyedEvents(AGGREGATE_ID, FACT_TYPE, "$.projectRoot")
  }

  const record: AccountProjectRegistry["record"] = async (input) => {
    const projectRoot = canonicalPathWithMissingTail(input.projectRoot)
    for (;;) {
      await replay()
      const existing = projection.getState().registrations.get(projectRoot)
      const attachedAt = input.lastAttachedAt ?? now()
      if (existing?.status === "known" && existing.project.lastAttachedAt >= attachedAt) return existing.project
      const id = existing === undefined ? randomUUID() : existing.status === "known" ? existing.project.id : existing.id
      const result = await store.appendGuarded({
          aggregateId: AGGREGATE_ID,
          type: FACT_TYPE,
          version: 1,
          timestamp: attachedAt,
          actor: "system",
          sessionId: "account",
          payload: { status: "known", projectRoot, id, label: input.label, lastAttachedAt: attachedAt },
          expectedSeq: store.aggregateSeq(AGGREGATE_ID) + 1,
      })
      if (result.kind === "stored") {
        const recorded = projection.getState().registrations.get(projectRoot)
        if (recorded?.status !== "known") throw new Error(`Stored account project did not project: ${projectRoot}`)
        store.pruneSupersededKeyedEvents(AGGREGATE_ID, FACT_TYPE, "$.projectRoot")
        return recorded.project
      }
    }
  }

  return {
    // A project whose directory is gone is forgotten at the read that finds
    // it gone, so no surface offers it and no open makes its directory again.
    async list() {
      await replay()
      const gone = current().filter((project) => !existsSync(project.projectRoot))
      for (const project of gone) {
        log.info("forgetting a registered project whose directory is gone", { projectId: project.id })
        await forget(project.projectRoot)
      }
      return current()
    },
    record,
    async register(projectRoot) {
      if (await knownProject(projectRoot) === undefined) await record({ projectRoot, label: basename(projectRoot) || projectRoot })
    },
    async recordUse(projectRoot) {
      const project = await knownProject(projectRoot)
      if (project === undefined || now() - project.lastAttachedAt < SAME_USE_MS) return
      await record({ projectRoot: project.projectRoot, label: project.label })
    },
    forget,
    profileStore: { dbFile, reader, writer: store, onStored: store.onStored },
    watch(listener) {
      watchers.add(listener)
      return () => { watchers.delete(listener) }
    },
    releasedHandoffs(lane) {
      return store.readInFlight(handoffScope(lane), HANDOFF_IN_FLIGHT_KIND).flatMap((row) => {
        const handoff = decodeReleasedHandoff(row)
        if (handoff === undefined) log.warn("replacement handoff row has a shape this release cannot read; it is left in place", { lane, key: row.key, version: String(row.payload.version) })
        return handoff ?? []
      })
    },
    async retireReleasedHandoff(lane, handoffId) {
      await store.dropInFlight(handoffScope(lane), HANDOFF_IN_FLIGHT_KIND, handoffId)
    },
    capacityWakes(lane) {
      return store.readInFlight(handoffScope(lane), CAPACITY_WAKE_IN_FLIGHT_KIND).flatMap((row) => {
        const { payload } = row
        const known = Object.keys(payload).sort().join(",") === "at,projectRoot,version"
        if (known && payload.version === 1 && payload.projectRoot === row.key && typeof payload.at === "number" && Number.isSafeInteger(payload.at)) {
          return [{ projectRoot: row.key, at: payload.at }]
        }
        log.warn("capacity wake row has a shape this release cannot read; it is left in place", { lane, key: row.key, version: String(payload.version) })
        return []
      })
    },
    async recordCapacityWake(lane, projectRoot, at) {
      if (at === null) await store.dropInFlight(handoffScope(lane), CAPACITY_WAKE_IN_FLIGHT_KIND, projectRoot)
      else await store.putInFlight(handoffScope(lane), CAPACITY_WAKE_IN_FLIGHT_KIND, projectRoot, { version: 1, projectRoot, at })
    },
    async dispose() {
      if (disposed) return
      disposed = true
      watchers.clear()
      unsubscribe()
      if (refreshPending) clearTimeout(refreshPending)
      fileWatcher.close()
      await store.close()
    },
  }
}

type RegistrationPayload =
  | { readonly status: "known"; readonly projectRoot: string; readonly id: string; readonly label: string; readonly lastAttachedAt: number }
  | { readonly status: "forgotten"; readonly projectRoot: string; readonly id: string }

function reduceRegistration(state: RegistryState, event: StoredFact): RegistryState {
  const fact = parseProjectionFact(event, parseAccountProjectFact)
  const registrations = new Map(state.registrations)
  const payload = fact.payload
  registrations.set(payload.projectRoot, payload.status === "known"
    ? { status: "known", project: { id: payload.id, projectRoot: payload.projectRoot, label: payload.label, lastAttachedAt: payload.lastAttachedAt } }
    : { status: "forgotten", id: payload.id, projectRoot: payload.projectRoot })
  return { registrations }
}

/** Each lane keeps its own capacity wakes: a service reads only what a
 *  service of its own lane left. */
function handoffScope(lane: ServeLane): string {
  return `serve:${lane}`
}

/** Only a recognized release shape can be converted and retired (ARCH-RUNTIME-034). */
function decodeReleasedHandoff({ key, payload }: InFlightRecord): ReleasedHandoff | undefined {
  const { version, handoffId, predecessorPid, requestedAt } = payload
  if (
    version !== 2
    || Object.keys(payload).sort().join(",") !== "handoffId,phoneAwakeRoots,predecessorPid,projectRoots,requestedAt,version"
    || handoffId !== key
    || typeof requestedAt !== "number"
    || typeof predecessorPid !== "number"
    || !Number.isSafeInteger(predecessorPid)
    || predecessorPid <= 0
  ) return undefined
  const projectRoots = projectRootList(payload.projectRoots)
  const phoneAwakeRoots = projectRootList(payload.phoneAwakeRoots)
  if (projectRoots === undefined || phoneAwakeRoots === undefined) return undefined
  return { handoffId, predecessorPid, projectRoots, phoneAwakeRoots }
}

function projectRootList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const roots = value.filter((root): root is string => typeof root === "string" && root.length > 0)
  return roots.length === value.length ? roots : undefined
}
