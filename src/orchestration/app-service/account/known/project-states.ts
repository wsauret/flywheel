import { entryName, type ProjectId } from "../../../../infra/projects/project-records.js"
import type { WaitingChats } from "../../../../infra/projects/project-stay.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import type { ForgetProjectOutcome } from "../../../../protocol/runtime/account-attach.js"
import type { KnownProjectState } from "../../../../protocol/rpc/account-feed.js"
import { isOnAnotherSystem, type ProjectHolder } from "../../../../protocol/runtime/project-holder.js"
import { startRefusalOf } from "../../../../protocol/runtime/serve-handshake.js"
import { projectOpenFailure } from "../../project-state/project-state-errors.js"
import { ProjectHeldError, projectHolder } from "../../runtime/project-serving-lane.js"
import type { AccountProject, AccountProjectRegistry } from "../account-project-registry.js"
import type { AccountService, ProjectSlot } from "../account-service.js"

const log = Log.create({ service: "known-projects" })

export interface ProjectReading {
  readonly id: ProjectId
  readonly projectRoot: string
  readonly label: string
  readonly lastUsedAt: number
  readonly colorSlot?: number
  readonly state: KnownProjectState
  /** The chats of a second store that wait to join. */
  readonly waiting?: WaitingChats
}

/** Answers which other process has a closed project open now. */
type HolderReading = (projectRoot: string) => ProjectHolder | undefined

/** The one owner of the known projects and the state of each, which every
 *  account surface reads: the project list of the local address and the
 *  account feed. A project is known from its first open on this machine until
 *  its folder is gone or a person removes it. */
export interface ProjectStates {
  /** Every known project as it stands now. `holderOf` answers for the
   *  projects that this service does not have open; without it, each is read
   *  from the project's folder. */
  list(holderOf?: HolderReading): readonly ProjectReading[]
  /** The project `id` as it stands now, or undefined while no list shows it. */
  read(id: ProjectId, holderOf?: HolderReading): ProjectReading | undefined
  /** The state of a project that has an entry, listed or not. `holderOf` answers as in `list`. */
  stateOf(project: Pick<AccountProject, "id" | "projectRoot">, holderOf?: HolderReading): KnownProjectState
  /** Tells the listener each project whose state or record can have changed. */
  watch(listener: (id: ProjectId) => void): () => void
  /** Removes a project from the known projects until this machine opens it
   *  again. A project that this service or another process uses stays, also
   *  when its last open here failed. */
  forget(id: string): ForgetProjectOutcome
  /** Saves a preset without opening the project. Throws for an unknown project or invalid preset. */
  setProjectColor(id: string, slot: number): void
}

export function createProjectStates(options: {
  /** Read at each call, because the service starts the surfaces that read this owner. */
  readonly service: () => Pick<AccountService<{ dispose(): Promise<void> }>, "project" | "watch">
  readonly registry: Pick<AccountProjectRegistry, "list" | "read" | "folders" | "forget" | "watch" | "setProjectColor">
  /** Told once a project left the known projects. */
  readonly forgotten: (id: ProjectId) => void
  /** Reads the holder where a call supplies no reading, from the project's folder by default. */
  readonly holderOf?: HolderReading | undefined
}): ProjectStates {
  const { service, registry } = options
  /** A folder that cannot be read names no holder, so it affects only its own
   *  project. The read of that project's chats, or its open, gives the reason. */
  const holder = ({ id, projectRoot }: Pick<AccountProject, "id" | "projectRoot">, holderOf = options.holderOf): ProjectHolder | undefined => {
    try {
      return holderOf === undefined ? projectHolder(registry.folders(id).stateDir) : holderOf(projectRoot)
    } catch {
      return undefined
    }
  }
  const stateOf = (project: Pick<AccountProject, "id" | "projectRoot">, holderOf?: HolderReading): KnownProjectState => knownProjectState(service().project(project.id), () => holder(project, holderOf))
  const reading = (project: AccountProject, holderOf?: HolderReading): ProjectReading => {
    const { id, projectRoot, label, lastAttachedAt, colorSlot, stay } = project
    return { id, projectRoot, label, lastUsedAt: lastAttachedAt, state: stateOf(project, holderOf), ...(colorSlot === undefined ? {} : { colorSlot }), ...(stay?.waiting === undefined ? {} : { waiting: stay.waiting }) }
  }
  return {
    list: (holderOf) => registry.list().map((project) => reading(project, holderOf)),
    read(id, holderOf) {
      const project = registry.read(id)
      return project && reading(project, holderOf)
    },
    stateOf,
    setProjectColor: (id, slot) => registry.setProjectColor(entryName(id), slot),
    watch(listener) {
      const stops = [service().watch((id) => { listener(id) }), registry.watch(listener)]
      return () => { for (const stop of stops) stop() }
    },
    forget(named) {
      const project = registry.read(entryName(named))
      if (!project) return "unknown"
      const { id, projectRoot } = project
      const slot = service().project(id)
      // A failed close keeps its runtime, which still uses the project.
      const usedHere = slot !== undefined && (slot.state !== "failed" || slot.runtime !== undefined)
      if (usedHere || holder(project) !== undefined) return "in-use"
      registry.forget(id)
      options.forgotten(id)
      log.info("a known project was removed from the list", { projectId: id, projectRoot, state: slot === undefined ? "asleep" : "failed" })
      return "removed"
    },
  }
}

/** The composition slot decides asleep, starting, open, closing, or failed. A
 *  project that holds nothing here is held while another process has it open.
 *  An open that such a process refused failed only while it held the project,
 *  so once it is gone the project is asleep. A holder on another system
 *  refuses at once each open that a client tries again, so the project stays
 *  held through those. */
function knownProjectState(slot: ProjectSlot<unknown> | undefined, holder: () => ProjectHolder | undefined): KnownProjectState {
  if (slot?.state === "open" || slot?.state === "closing") return { kind: slot.state }
  const refused = slot?.state === "opening" ? slot.refused : slot?.error
  const elsewhere = startRefusalOf(refused)?.kind === "open-on-another-system"
  const error = refused === undefined || elsewhere || refused instanceof ProjectHeldError ? undefined : projectOpenFailure(refused)
  if (slot?.state === "opening" && !(elsewhere && isOnAnotherSystem(holder()))) return { kind: "starting", ...(error === undefined ? {} : { error }) }
  if (error !== undefined) return { kind: "failed", error }
  const by = holder()
  return by === undefined ? { kind: "asleep" } : { kind: "held", by }
}
