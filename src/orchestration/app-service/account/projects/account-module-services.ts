import type { Schema } from "effect"
import type { ClientPlaces } from "../../projections/client-places.js"
import type { ProjectStorage } from "./project-storage.js"
import type { ProjectId, RecordedProject } from "../../../../infra/projects/project-records.js"
import type { LauncherContext } from "../../../../infra/process-supervisor.js"
import type { AsyncEventStateReadSurface } from "../../../../infra/substrate/store/event-store-types.js"
import { awaitWithAbortSignal } from "../../../../infra/timing/abort.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import type { ProjectOffers } from "../../../../protocol/client/projects/add-project.js"
import type { AccountModuleRequest } from "../../../../protocol/runtime/account-attach.js"
import type { RuntimeUnreadChatsSnapshotResult } from "../../../../protocol/session/unread-protocol-types.js"
import { composeModuleServices, NO_MODULE_SERVICES, type ModuleServiceHandle, type ModuleServices } from "../../../../infra/definitions/modules/module-service.js"
import type { FirstPartyModule, FirstPartyModuleComposition } from "../../../module-contract/module-catalog.js"
import type { ProjectTaskRequest } from "../../../module-contract/module-project-task.js"
import type { RuntimeChatDefault } from "../../../../protocol/runtime/app-service-types.js"
import { composeServiceInstances, type ComposedModuleServices, type ModuleProcessServices } from "../../executor/execution/module-service-host.js"
import type { RuntimeConfigOwner } from "../../../config/runtime-config-owner.js"
import { ProjectExecutionStopping } from "../../executor/project-execution-channel.js"
import type { RuntimeFaultReporter } from "../../executor/runtime-fault-reporting.js"
import type { AccountProjectClone } from "../project-management/account-project-clone.js"
import type { AccountProjectRegistry } from "../account-project-registry.js"
import type { AccountFeed } from "../connections/account-feed.js"
import type { ProjectStates } from "../known/project-states.js"
import { powerReserved, type AccountService } from "../account-service.js"
import type { SettledControlUiAssetState } from "../web-serving/control-ui-assets.js"

/** Account-side project ports. Notifications cross to their owning authority;
 * no session store, runner, auth runtime, or writable database is available. */
export type AccountProjectModuleServices = Pick<ModuleProcessServices,
  "transports" | "onFrontendEvent" | "onSelectionChanged" | "notify" |
  "directories" | "publish" | "snapshotPosition" | "launcher" | "modules" | "enabled" | "eventWriter" | "onStored" | "projectionReader" | "profileStore" | "authProfileId"> & {
    /** The account's configuration authority, with the use-time read that a decision made as it acts needs. */
    readonly config: Pick<RuntimeConfigOwner, "snapshot" | "subscribe" | "mutateSection" | "useTimeObserver">
    readonly eventStore: AsyncEventStateReadSurface
    /** Reads the project's set of stopped unread chats, as a client's
     *  `unreadChatsSnapshot` does (ARCH-PROTOCOL-072). The set publishes its
     *  changes on the frontend events once something has read it. */
    readonly readUnreadChats: () => Promise<RuntimeUnreadChatsSnapshotResult>
    /** Where the project's clients look. Read only from a service start hook
     *  or a later call, because the client facade opens after the services. */
    readonly clientPlaces: () => ClientPlaces
    /** The model that a new chat of the project uses, as the executor last resolved it. */
    readonly chatDefault: () => RuntimeChatDefault
    /** The project's store usage and its Reclaim storage command (ARCH-RUNTIME-083). */
    readonly storage: ProjectStorage
    readonly projectRegistry: Omit<AccountProjectRegistry, "dispose">
    /** The state of each known project in this account, and the one way to forget a project. */
    readonly projectStates: Pick<ProjectStates, "stateOf" | "watch" | "forget">
    /** The project's record as this open found it. */
    readonly project: RecordedProject
    /** The account's one web client resolution. Absent in a composition no
     *  account serves, which serves no client. */
    readonly webClient?: () => Promise<SettledControlUiAssetState>
    /** The account's module services, and why some could not start.
     *  Absent in a composition no account serves. */
    readonly accountModules?: AccountModules
    /** Runs one `projectTasks` contribution in this project's executor (ARCH-RUNTIME-106). Rejects with what the task
     *  threw, with the signal's reason when the caller withdraws it, and with `ProjectExecutionStopping` when the project closes. */
    readonly runTask: (task: ProjectTaskRequest, signal: AbortSignal) => Promise<Schema.Json>
    /** Hears the session of each new message of the person as the runtime accepts it, also one that is held until the agent
     *  takes it up, until the returned function runs. A refused message and a copy of a recorded one are not heard. */
    readonly onPersonMessage: (listener: (sessionId: string) => void) => () => void
    /** Persists when `source` has work next, in epoch milliseconds, or that it has none, so the account opens a closed
     *  project for it (ARCH-RUNTIME-112). Rejects when the account cannot record it. */
    readonly reportDeadline: (source: string, at: number | null) => Promise<void>
    /** Reads the current episode's failed report without broadcasting its content. */
    readonly readFaultReport?: (source: "executor" | "service") => string | undefined
  }

export interface AccountModuleService {
  /** Work not yet represented by a project slot that must block a host stop. */
  busy?(): boolean
  /** An enabled module may report a runtime fault, without delaying fault publication. */
  readonly reportFault?: RuntimeFaultReporter
  /** Settles this module's dormant project resources before a live owner starts. */
  prepareProject?(id: ProjectId): Promise<void>
  /** The module's Keep awake for phone references, one per project a phone
   *  woke. `held` answers whether the project's serving marker must keep it
   *  across a stop. `hold` takes it again when the service opens a project
   *  whose marker names it. */
  readonly phoneKeepAwake?: { held(id: ProjectId): boolean; hold(id: ProjectId): Promise<void> }
  /** Serves one request that a client sends this module on an account
   *  attach, which opens no project: sends each answer through `answer` and
   *  settles when the request ends. `withdrawn` aborts when the client
   *  leaves first. A rejection is the failure the client reads. */
  readonly serveRequest?: AccountModuleRequestServer
  dispose(): Promise<void>
}

export type AccountModuleRequestServer = (request: AccountModuleRequest, answer: (payload: Schema.Json) => Promise<void>, withdrawn: AbortSignal) => Promise<void>

/** The configuration values an account service's constructor reads. */
export type AccountModuleServiceInputs = Schema.Json

/** `webClient` is the account's one web client resolution: the identity and
 *  build the service serves to every surface, the phone's included. */
export interface AccountModuleServiceOptions<Runtime extends { dispose(): Promise<void> }> extends Required<Pick<AccountProjectModuleServices, "webClient">> {
  readonly userDataRoot: string
  readonly version: string
  readonly registry: AccountProjectRegistry
  readonly projects: AccountService<Runtime>
  /** Machine-wide access for an admitted device. Only choosing an offer opens a project. */
  readonly projectOffers?: (caller: string) => ProjectOffers
  readonly webSessions?: { readonly serve: AccountFeed["serveWeb"]; readonly forget: ProjectStates["forget"]; readonly setProjectColor: ProjectStates["setProjectColor"] }
  /** The account's one owner of project creation from a repository. */
  readonly projectClone: Pick<AccountProjectClone, "clone">
  readonly launcher: LauncherContext
  readonly config: { readonly [key: string]: unknown }
  /** The account's configuration authority, for a service that reads the current choices at each use, reads the file as
   *  it is at use time, or records a choice. */
  readonly configOwner: Pick<RuntimeConfigOwner, "snapshot" | "mutateSection" | "useTimeObserver">
  /** Hears each write of the file `name` directly in the account's data root, until the returned function runs. A call is a
   *  hint to read the file again, and one write can give several. It rides on the account's one watch, because each
   *  further watch of a directory can stop the event loop of a macOS process for some hundred milliseconds. */
  readonly onAccountFile: (name: string, listener: () => void) => () => void
  /** Runs one `projectTasks` contribution in the executor of a project, which it opens when it is closed and which stays
   *  open meanwhile (ARCH-RUNTIME-106). A task that an end of the executor or of the project cut runs again in the next one.
   *  Rejects with what the task threw, when the project cannot open or the module is off for it, and with the signal's
   *  reason when the caller withdraws it. While the account service stops, it settles only once the caller withdraws the
   *  task, so a stop never looks like a failure of the task. */
  readonly runProjectTask: (projectRoot: string, task: ProjectTaskRequest, signal: AbortSignal) => Promise<Schema.Json>
}

/** The open runtime of a project. `runTask` rejects with `ProjectExecutionStopping` when the project closes. */
interface TaskRuntime { runTask(task: ProjectTaskRequest, signal: AbortSignal): Promise<Schema.Json> }

/** Runs the tasks of account services through every close of their project (ARCH-RUNTIME-106). `stopping` aborts when the
 *  account service begins to stop. */
export function createProjectTaskRunner({ open, stopping }: {
  readonly open: (projectRoot: string) => Promise<TaskRuntime>
  readonly stopping: AbortSignal
}): AccountModuleServiceOptions<{ dispose(): Promise<void> }>["runProjectTask"] {
  return async (projectRoot, task, signal) => {
    for (;;) {
      try {
        const project = await awaitWithAbortSignal(open(projectRoot), signal)
        signal.throwIfAborted()
        return await project.runTask(task, signal)
      } catch (error) {
        // The projects close before the module services are disposed of, so the task's module learns of the stop only later.
        // Until it withdraws the task, no answer tells it that the task failed.
        if (stopping.aborted) await aborted(signal)
        signal.throwIfAborted()
        if (!(error instanceof ProjectExecutionStopping)) throw error
      }
    }
  }
}

const aborted = (signal: AbortSignal): Promise<void> => new Promise((resolve) => {
  if (signal.aborted) resolve()
  else signal.addEventListener("abort", () => resolve(), { once: true })
})

/** The account-lifetime module services one start brought up, and each
 *  module whose service threw as it started, by module id, with what it
 *  threw. */
export interface AccountModuleServicesStart {
  readonly services: readonly AccountModuleService[]
  /** The same services by the module that owns each. */
  readonly byModule: ModuleServices
  readonly failures: ReadonlyMap<string, unknown>
}

/** What the account-lifetime half of each module is to the account's projects.
 *  The account service keeps one for the account and hands it to every
 *  project it opens. */
export interface AccountModules {
  /** The module's own account service, or undefined while it does not run:
   *  before the account admits work, while the module is off, and after a
   *  failed start. A changed configuration can replace it, so a caller reads
   *  it at each use. */
  service<T>(handle: ModuleServiceHandle<T>): T | undefined
  /** Why the module's service could not start, from that start until a later
   *  start succeeds, so a module states it where its state already shows. */
  fault(moduleId: string): string | undefined
  /** Hears each change of any of these until the returned function runs. */
  subscribe(listener: () => void): () => void
}

/** Tells module services which file the account's one watch of its data root heard of. */
export function createAccountFileHints() {
  const listeners = new Set<{ readonly name: string; readonly listener: () => void }>()
  return {
    onAccountFile(name: string, listener: () => void): () => void {
      const entry = { name, listener }
      listeners.add(entry)
      return () => { listeners.delete(entry) }
    },
    /** `file` is null when the watch lost track of the name, as Windows does for many writes at once. It can be any file. */
    heard(file: string | null): void {
      for (const { name, listener } of listeners) if (file === null || file === name) listener()
    },
  }
}

/** Holds the services that the last start brought up, for the account and for every project it opens. */
export function createAccountModules() {
  let current: AccountModuleServicesStart = { services: [], byModule: NO_MODULE_SERVICES, failures: new Map() }
  const listeners = new Set<() => void>()
  const faults = ({ failures }: AccountModuleServicesStart): ReadonlyMap<string, string> => new Map([...failures].map(([module, error]) => [module, errorMessage(error)]))
  return {
    service: (handle) => current.byModule.get(handle),
    fault: (moduleId) => faults(current).get(moduleId),
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    services: () => current.services,
    started(next) {
      const same = Bun.deepEquals(faults(next), faults(current)) && next.services.length === current.services.length && next.services.every((service, index) => service === current.services[index])
      current = next
      if (!same) for (const listener of listeners) listener()
    },
  } satisfies AccountModules & { services(): readonly AccountModuleService[]; started(next: AccountModuleServicesStart): void }
}

/** Reconcile admitted account services on the caller's serialized configuration lane.
 * Only changed constructor inputs or selection replace a service. Constructor failures
 * stay isolated to their module until its inputs change. Disposal joins all live services. */
export function createAccountModuleServiceOwner<Runtime extends { dispose(): Promise<void> }>(options: Omit<AccountModuleServiceOptions<Runtime>, "config"> & {
  readonly onStartFailure: (module: string, error: unknown) => void
}) {
  type Entry = { readonly inputs: AccountModuleServiceInputs; readonly module: string } & (
    | { readonly kind: "ready"; readonly service: AccountModuleService }
    | { readonly kind: "failed"; readonly error: unknown }
  )
  const entries = new Map<string, Entry>()
  let disabled = new Set<string>()
  return {
    async reconcile(composition: FirstPartyModuleComposition, config: AccountModuleServiceOptions<Runtime>["config"]): Promise<AccountModuleServicesStart> {
      disabled = new Set(composition.installedContributions.filter(({ domain, module }) => domain === "accountServices" && !composition.enabledModuleIds.includes(module)).map(({ module }) => module))
      const desired = composition.contributions.filter((contribution) => contribution.domain === "accountServices").map((contribution) => ({
        contribution,
        key: `${contribution.module}:${contribution.id}`,
        inputs: contribution.value.configuration(config),
      }))
      const desiredInputs = new Map(desired.map((entry) => [entry.key, entry.inputs]))
      const obsolete = [...entries].filter(([key, entry]) => !desiredInputs.has(key) || !Bun.deepEquals(desiredInputs.get(key), entry.inputs, true))
      await Promise.all(obsolete.map(async ([key, entry]) => {
        if (entry.kind === "ready") await entry.service.dispose()
        entries.delete(key)
      }))
      for (const { key, inputs, contribution } of desired) {
        if (entries.has(key)) continue
        try {
          entries.set(key, { kind: "ready", inputs, module: contribution.module, service: contribution.value.create({ ...options, config }) })
        } catch (error) {
          entries.set(key, { kind: "failed", inputs, module: contribution.module, error })
          options.onStartFailure(contribution.module, error)
        }
      }
      return {
        services: [...entries.values()].flatMap((entry) => entry.kind === "ready" ? [entry.service] : []),
        byModule: composeModuleServices([...entries.values()].flatMap((entry) => entry.kind === "ready" ? [[entry.module, entry.service] as const] : [])),
        failures: new Map([...entries.values()].flatMap((entry) => entry.kind === "failed" ? [[entry.module, entry.error]] : [])),
      }
    },
    /** Serves a `module` attach through the request server of `module`'s
     *  live account service. Rejects with the reason the client prints when
     *  the module is off for the account or its service could not start. */
    async serveRequest(module: string, request: AccountModuleRequest, answer: (payload: Schema.Json) => Promise<void>, withdrawn: AbortSignal): Promise<void> {
      const entry = [...entries.values()].find((candidate) => candidate.module === module && (candidate.kind === "failed" || candidate.service.serveRequest !== undefined))
      if (entry?.kind === "failed") throw new Error(`The ${module} module's account service could not start: ${errorMessage(entry.error)}`)
      if (request.type === "idle") {
        // Disabled services are idle only after disposal. An admitted service
        // still owns its own answer, even while the selection changes.
        const busy = [...options.projects.slots().values()].some(slot => slot.state !== "failed" || slot.runtime !== undefined)
          || [...entries.values()].some(item => item.kind === "ready" && item.service.busy?.())
        if (busy || (!entry && disabled.has(module))) return answer({ type: "idle", idle: !busy })
      } else if (powerReserved()) throw new Error("This machine is stopping. Try again after it starts.")
      if (entry?.service.serveRequest === undefined) throw new Error(`The ${module} module is off for this account.`)
      await entry.service.serveRequest(request, answer, withdrawn)
    },
    async dispose() {
      await Promise.all([...entries.values()].map((entry) => entry.kind === "ready" ? entry.service.dispose() : undefined))
      entries.clear()
    },
  }
}

/** State-backed control services run in the account when attached, or in
 *  the standalone host, such as a headless run, where the account's ports,
 *  such as `storage`, are absent. */
export type ControlModuleServices = Pick<ModuleProcessServices, "projectionReader" | "eventWriter" | "onStored" | "publish" | "notify" | "profileStore" | "authProfileId" | "onFrontendEvent"> & Partial<Pick<AccountProjectModuleServices, "storage">>

/** Constructs only account-placed services from the installed module catalog. */
export function composeAccountProjectModuleServices(modules: readonly FirstPartyModule[], enabledModuleIds: () => readonly string[], kernel: Omit<AccountProjectModuleServices, "modules" | "enabled">): ComposedModuleServices {
  return composeServiceInstances(modules, enabledModuleIds, (module, services, enabled) =>
    module.host === "account" || module.host === "control" ? module.service?.create({ ...kernel, modules: services, enabled }) : undefined)
}
