import type { RuntimeBackgroundLane } from "./background/runtime-background-lane.js"
import type { SessionSummaryIndex } from "../session/metadata/catalog/summary-index/session-summary-index.js"
import type { SessionHolder } from "./account/projects/session-holds.js"
import type { Schema } from "effect"
import type { ChatInputLike } from "../../infra/substrate/events/chat-input.js"
import type { AsyncEventStateReadSurface, AsyncEventWriter, EventStoreReadSurface, StoredFact } from "../../infra/substrate/store/event-store-types.js"
import type { ModuleServices } from "../../infra/definitions/modules/module-service.js"
import { PROTOCOL_MODULE_WORKSPACE_DOMAINS } from "../../protocol/modules.js"
import { workspaceDomainCursor } from "../../protocol/runtime/runtime-ui-protocol-types.js"
import type { ProtocolBackgroundDomain, ProtocolBackgroundQuery, ProtocolBackgroundQueryResult, ProtocolBackgroundSnapshot, ProtocolModuleMutation, ProtocolModuleMutationResult, ProtocolModuleMutationType, ProtocolModuleQuery, ProtocolModuleQueryResult, ProtocolModuleQueryType, ProtocolRegistryModule } from "../../protocol/modules.js"
import type { BackgroundSnapshotOf, ProtocolBackgroundQueryOf, ProtocolDomainQuery, ProtocolDomainSnapshot, ProtocolModule, ProtocolMutationOf, ProtocolMutationRequest, ProtocolMutationResult, ProtocolQueryOf, ProtocolQueryRequest, ProtocolQueryResult } from "../../protocol/protocol-module.js"
import type { RuntimeUiPatch, RuntimeUiPatchInput } from "../../protocol/runtime/runtime-ui-protocol-types.js"
import type { RuntimeUiPatchSequencer } from "./projections/runtime-ui-patch-sequencer.js"
import type { ProjectDefinitionRegistry } from "../../workflows/definitions/definition-registry.js"
import type { FirstPartyModule } from "../module-contract/module-catalog.js"
import type { SessionStore } from "../session-store/types.js"
import type { SessionManager } from "../session/manager.js"
import type { SessionKind } from "../session/metadata/types.js"
import type { ResumeAnswer } from "../session/control/resume-deadline.js"
import type { ChatRunner } from "../chat/runner-types.js"
import type { RuntimeSupervisor } from "./supervisor/runtime-supervisor-types.js"

/** What the runtime hands a module that serves protocol domains: the kernel
 *  authorities its projections read and publish through, and the module
 *  services composition built. Every other field is a kernel authority; a
 *  module-owned value lives in the module's own service or runtime. */
export interface ModuleProtocolServices {
  readonly eventStore: AsyncEventStateReadSurface
  readonly projectionReader: AsyncEventStateReadSurface
  readonly eventWriter: AsyncEventWriter
  readonly manager: Pick<SessionManager, "read" | "createChatFromContext">
  readonly sessionStore: SessionStore
  /** A person's Interrupt of a session, the one Interrupt of every session
   *  (`RuntimeSupervisor.interruptSession`). Answers whether anything was
   *  interrupted. */
  readonly interruptSession: (sessionId: string) => Promise<boolean>
  /** Submit a person's message through the chat actor, including its durable queue and receipt check. */
  readonly sendChat?: RuntimeSupervisor["sendChat"]
  /** The project's definition registry, the same one every runner reads. */
  readonly definitions: ProjectDefinitionRegistry
  /** The store's post-commit broadcast. */
  readonly onStored: (listener: (facts: readonly StoredFact[]) => void) => () => void
  /** Runs after the module selection changed, when the services of the selected modules exist. */
  readonly onSelectionChanged: (listener: () => void) => () => void
  readonly publish: (input: RuntimeUiPatchInput) => RuntimeUiPatch | undefined
  readonly snapshotPosition: RuntimeUiPatchSequencer["snapshotPosition"]
  readonly hasLiveSession: (sessionId: string) => boolean
  /** Attaches a chat session's runner, idle, activating the session first
   *  when no client holds it open (ARCH-SESSIONS-038); undefined when the session cannot
   *  be activated. Module work that continues under a parent session, such as
   *  a child's resume, runs through the parent's runner. */
  readonly openChatRunner?: (sessionId: string) => Promise<ChatRunner | undefined>
  /** Attaches a chat session's runner, idle, for a person's shell command,
   *  activating the session first when no client holds it open. Unlike
   *  `openChatRunner`, it attaches also while the agent's current directory is
   *  gone, because the command starts in the project root; agent work stays
   *  refused until the directory exists again. Undefined when the session
   *  cannot be activated. */
  readonly openCommandHost?: (sessionId: string) => Promise<ChatRunner | undefined>
  /** Durable history for a session that is not live, read on the background
   *  Worker through the module's own background reader. */
  readonly background: <Domain extends ProtocolBackgroundDomain>(domain: Domain, sessionId: string) => Promise<ProtocolBackgroundSnapshot<Domain>>
  /** Delegate an admitted query to its durable reader. */
  readonly backgroundQuery: RuntimeBackgroundLane["moduleQuery"]
  /** The process-scoped module services; a module reads its own through its handle. */
  readonly modules: ModuleServices
  /** Whether this module is in the live selection. A module whose views must
   *  vanish when it is turned off answers empty and refuses its mutations while
   *  this is false; one that renders durable history serves regardless (ARCH-RUNTIME-068, ARCH-STRUCTURE-029). */
  readonly enabled: () => boolean
}

/** Account module protocols read their service and publish through account UI sequencing. */
export type AccountModuleProtocolServices = Pick<ModuleProtocolServices, "modules" | "enabled" | "publish" | "snapshotPosition">

type DomainsOf<M extends ProtocolModule> = M["domains"][number]
type SnapshotsOf<M extends ProtocolModule> = ProtocolDomainQuery<DomainsOf<M>>
type BackgroundQueriesOf<M extends ProtocolModule> = ProtocolBackgroundQueryOf<readonly [M]>
/** The queries that the module's live half answers. The background Worker answers the others. */
type QueriesOf<M extends ProtocolModule> = Exclude<ProtocolQueryOf<readonly [M]>, { readonly background: true }>
type MutationsOf<M extends ProtocolModule> = ProtocolMutationOf<readonly [M]>
type BackgroundDomainsOf<M extends ProtocolModule> = Extract<DomainsOf<M>, { readonly snapshot: { readonly background: Schema.Top } }>

/** One server per read the module's contract declares: each domain's
 *  snapshot query and each module query that it does not leave to the
 *  background Worker. A declared read without a server is
 *  a compile error, which is what makes a domain complete only when its
 *  module can answer it. */
type ModuleQueryServers<M extends ProtocolModule> =
  & { readonly [Type in SnapshotsOf<M>["type"]]: (query: Extract<SnapshotsOf<M>, { readonly type: Type }>) => Promise<ProtocolDomainSnapshot<Extract<DomainsOf<M>, { readonly snapshot: { readonly query: Type } }>>> }
  & { readonly [Type in QueriesOf<M>["query"]]: (query: Extract<ProtocolQueryRequest<QueriesOf<M>>, { readonly type: Type }>) => Promise<ProtocolQueryResult<Extract<QueriesOf<M>, { readonly query: Type }>>> }

/** One handler per mutation the module's contract declares. `connection` aborts when the client connection that sent the
 *  mutation ends, and is the same signal for each mutation of that connection, so a module can hold something for as long
 *  as a client is there. Only a module that the account hosts gets one. */
type ModuleMutationServers<M extends ProtocolModule> = {
  readonly [Type in MutationsOf<M>["type"]]: (mutation: Extract<ProtocolMutationRequest<MutationsOf<M>>, { readonly type: Type }>, connection?: AbortSignal) => Promise<ProtocolMutationResult<Extract<MutationsOf<M>, { readonly type: Type }>>>
}

/** The kinds of session a module can own: every kind but the kernel's chat. */
type ModuleSessionKind = Exclude<SessionKind, "chat">

/** How a module answers a person's message to one of its sessions. */
type SessionSendAnswer = { readonly ok: true; readonly confirmedSubmissionIds?: readonly string[]; readonly inTranscript?: boolean } | { readonly ok: false; readonly error: string; readonly kind?: "handing_off" }

/** The owner of one kind of session. The kernel mutations that address any
 *  session route here by the kind of the session. */
interface ModuleSessionOwner {
  readonly kind: ModuleSessionKind
  /** A person's message (`session.send`). The module delivers through the
   *  kernel delivery operation and starts the work of an interrupted session
   *  again (PI-INTERACTION-050). */
  send(sessionId: string, input: ChatInputLike, newAssignment?: true): Promise<SessionSendAnswer>
  /** A person's Resume (`chat.resume`), for a kind whose rows admit that
   *  action. It continues the session's interrupted work without a new
   *  message (PI-INTERACTION-044). */
  resume?(sessionId: string): Promise<ResumeAnswer>
}

/** The live half: constructed once per runtime composition, answers the
 *  module's reads and mutations and publishes its patches until disposed. A
 *  module without mutations states an empty `mutate`, so a declared mutation
 *  without a handler is a compile error the same way a read is. */
export interface ModuleProtocolRuntime<M extends ProtocolModule> {
  readonly serve: ModuleQueryServers<M>
  readonly mutate: ModuleMutationServers<M>
  /** The owner of the kind of session that this module owns, if any. */
  readonly session?: ModuleSessionOwner
  dispose(): void
}

/** The durable half: one reader per domain that declares a background codec
 *  and one per background query, constructed on the read-only background
 *  Worker. */
export type ModuleBackgroundReaders<M extends ProtocolModule> = {
  readonly [Name in BackgroundDomainsOf<M>["domain"]]: (sessionId: string) => Promise<BackgroundSnapshotOf<ProtocolDomainSnapshot<Extract<BackgroundDomainsOf<M>, { readonly domain: Name }>>>>
} & {
  readonly [Type in BackgroundQueriesOf<M>["query"]]: (query: Extract<ProtocolQueryRequest<BackgroundQueriesOf<M>>, { readonly type: Type }>) => Promise<ProtocolQueryResult<Extract<BackgroundQueriesOf<M>, { readonly query: Type }>>>
}

interface ModuleBackgroundContext {
  readonly projectRoot: string
  readonly summaries: () => SessionSummaryIndex
}

type ModuleProtocolDeclaration<M extends ProtocolRegistryModule, Services> =
  & {
    readonly contract: M
    readonly create: (services: Services) => ModuleProtocolRuntime<M>
  }
  & ([BackgroundDomainsOf<M> | BackgroundQueriesOf<M>] extends [never]
    ? { readonly background?: undefined }
    : { readonly background: (reader: EventStoreReadSurface, context: ModuleBackgroundContext) => ModuleBackgroundReaders<M> })

/** Any module read the registry declares, any mutation answer, and any background answer. */
type ModuleReadAnswer = ProtocolModuleQueryResult<ProtocolModuleQueryType>
type ModuleMutationAnswer = ProtocolModuleMutationResult<ProtocolModuleMutationType>
type ModuleBackgroundAnswer = ProtocolBackgroundSnapshot<ProtocolBackgroundDomain> | ProtocolBackgroundQueryResult<ProtocolBackgroundQuery["type"]>

/** The declaration as composition reads it, with the per-query, per-mutation,
 *  and per-domain keys erased: composition routes by discriminant and never
 *  names a module. */
export interface ModuleProtocolContribution<Services = ModuleProtocolServices> {
  readonly contract: ProtocolModule
  readonly create: (services: Services) => {
    readonly serve: { readonly [query: string]: (query: never) => Promise<ModuleReadAnswer> }
    readonly mutate: { readonly [type: string]: (mutation: never, connection?: AbortSignal) => Promise<ModuleMutationAnswer> }
    readonly session?: ModuleSessionOwner
    dispose(): void
  }
  readonly background?: (reader: EventStoreReadSurface, context: ModuleBackgroundContext) => { readonly [domainOrQuery: string]: (request: never) => Promise<ModuleBackgroundAnswer> }
}

/** Types a module's protocol declaration against its own contract, which must
 *  be in the registry, so the servers, handlers, and readers it writes are
 *  checked read by read, mutation by mutation, and domain by domain, and
 *  hands composition the erased contribution. */
export function moduleProtocol<M extends ProtocolRegistryModule, Services = ModuleProtocolServices>(declaration: ModuleProtocolDeclaration<M, Services>): ModuleProtocolContribution<Services> {
  return declaration
}

export interface ModuleProtocolRoutes {
  serve<Q extends ProtocolModuleQuery>(query: Q): Promise<ProtocolModuleQueryResult<Q["type"]>>
  mutate<C extends ProtocolModuleMutation>(mutation: C, connection?: SessionHolder): Promise<ProtocolModuleMutationResult<C["type"]>>
  /** A person's message to a session whose kind a module owns. */
  send(kind: ModuleSessionKind, sessionId: string, input: ChatInputLike, newAssignment?: true): Promise<SessionSendAnswer>
  /** A person's Resume of a session whose kind a module owns. */
  resume(kind: ModuleSessionKind, sessionId: string): Promise<ResumeAnswer>
  dispose(): void
}

export interface AccountModuleProtocolRoutes extends ModuleProtocolRoutes {
  /** Tests the registered discriminant without constructing an execution request.
   *  A request this account instance owns is, by registration, a module query or mutation. */
  owns<R extends { readonly type: string }>(request: R): request is R & (ProtocolModuleQuery | ProtocolModuleMutation)
  /** Aborts the signal that the mutations of `connection` got. */
  disconnect(connection: SessionHolder): void
}

/** Constructs the protocol runtime of every installed module that declares
 *  one and routes each module read and mutation to the handler registered
 *  under its discriminant. Installed, not enabled: a disabled module keeps its
 *  durable history readable (ARCH-STRUCTURE-029), so its domains stay served. */
export function composeModuleProtocolRuntimes(modules: readonly FirstPartyModule[], services: Omit<ModuleProtocolServices, "enabled">, enabledModuleIds: () => readonly string[], accountAttached = false): ModuleProtocolRoutes {
  const runtimes = modules.flatMap((module) => module.host !== "account" && !(accountAttached && module.host === "control") && module.protocol
    ? [module.protocol.create({ ...services, enabled: () => enabledModuleIds().includes(module.id) })]
    : [])
  return protocolRoutes(runtimes)
}

/** Account queries and mutations share the same account-side service instance.
 *  A module that is off answers empty views, so `selectionChanged`, called
 *  after each change of the live selection, has clients read the workspace
 *  views of every module that it turned on or off again (PI-CAP-001). The
 *  executor's own announcement of the change can reach a client before the
 *  account reads the new selection. */
export function composeAccountModuleProtocolRuntimes(modules: readonly FirstPartyModule[], services: Omit<AccountModuleProtocolServices, "enabled">, enabledModuleIds: () => readonly string[]): AccountModuleProtocolRoutes & { selectionChanged(): void } {
  const served = modules.flatMap(({ id, host, protocol }) => (host === "account" || host === "control") && protocol ? [{ id, protocol }] : [])
  let selection = new Set(enabledModuleIds())
  return {
    ...protocolRoutes(served.map(({ id, protocol }) => protocol.create({ ...services, enabled: () => enabledModuleIds().includes(id) }))),
    selectionChanged() {
      const previous = selection
      selection = new Set(enabledModuleIds())
      for (const { id, protocol } of served) {
        if (previous.has(id) === selection.has(id)) continue
        const names = new Set(protocol.contract.domains.map(({ domain }) => domain))
        for (const domain of PROTOCOL_MODULE_WORKSPACE_DOMAINS) {
          if (names.has(domain)) services.publish({ cursor: workspaceDomainCursor(domain), payload: { kind: "runtime.invalidate", reason: "rebase" } })
        }
      }
    },
  }
}

function protocolRoutes(runtimes: readonly ReturnType<ModuleProtocolContribution["create"]>[]): AccountModuleProtocolRoutes {
  const servers = new Map(runtimes.flatMap((runtime) => Object.entries(runtime.serve)))
  const handlers = new Map(runtimes.flatMap((runtime) => Object.entries(runtime.mutate)))
  const owners = new Map(runtimes.flatMap((runtime) => runtime.session ? [[runtime.session.kind, runtime.session] as const] : []))
  // A connection that ended keeps its entry, so a mutation that it sent before still finds the abort.
  const lives = new WeakMap<SessionHolder, AbortController>()
  function lifeOf(connection: SessionHolder): AbortController {
    const life = lives.get(connection) ?? new AbortController()
    lives.set(connection, life)
    return life
  }
  return {
    owns<R extends { readonly type: string }>(request: R): request is R & (ProtocolModuleQuery | ProtocolModuleMutation) {
      return servers.has(request.type) || handlers.has(request.type)
    },
    serve(query) {
      const serve = servers.get(query.type)
      if (!serve) throw new Error(`No installed module serves ${query.type}`)
      // SAFETY: the server registered under `query.type` is the one its module declared for exactly that read, so it accepts this query and answers that read's declared result; the map erases both.
      // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: registry lookup by query discriminant
      return serve(query as never) as Promise<ProtocolModuleQueryResult<(typeof query)["type"]>>
    },
    mutate(mutation, connection) {
      const handle = handlers.get(mutation.type)
      if (!handle) throw new Error(`No installed module handles ${mutation.type}`)
      // SAFETY: the handler registered under `mutation.type` is the one its module declared for exactly that mutation, so it accepts this request and answers that mutation's declared result; the map erases both.
      // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: registry lookup by mutation type
      return handle(mutation as never, connection && lifeOf(connection).signal) as Promise<ProtocolModuleMutationResult<(typeof mutation)["type"]>>
    },
    async send(kind, sessionId, input, newAssignment) {
      return owners.get(kind)?.send(sessionId, input, newAssignment) ?? { ok: false, error: `No installed module takes messages for a ${kind}` }
    },
    async resume(kind, sessionId) {
      return owners.get(kind)?.resume?.(sessionId) ?? { ok: false, error: `No installed module resumes a ${kind}` }
    },
    disconnect(connection) { lifeOf(connection).abort() },
    dispose() {
      for (const runtime of runtimes) runtime.dispose()
    },
  }
}

/** The background Worker's lookup: the durable reader every installed module
 *  declares, keyed by the domain or the query that it answers. */
export function composeModuleBackgroundReaders(modules: readonly FirstPartyModule[], reader: EventStoreReadSurface, context: ModuleBackgroundContext) {
  const readers = new Map(modules.flatMap((module) => module.protocol?.background ? Object.entries(module.protocol.background(reader, context)) : []))
  const read = (name: string, request: string | ProtocolBackgroundQuery): Promise<ModuleBackgroundAnswer> => {
    const answer = readers.get(name)
    if (!answer) throw new Error(`No installed module serves ${name} from durable history`)
    // SAFETY: the reader registered under `name` is the one its module declared for exactly that domain or query, so it accepts the domain's session id or that query; the map erases both.
    // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: registry lookup by domain name or query discriminant
    return answer(request as never)
  }
  return {
    snapshot: (domain: ProtocolBackgroundDomain, sessionId: string) => read(domain, sessionId),
    query: (query: ProtocolBackgroundQuery) => read(query.type, query),
  }
}
