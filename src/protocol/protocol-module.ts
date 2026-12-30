import { Schema } from "effect"
import type { BudgetView } from "./session/budget-protocol-types.js"
import type { exactStruct } from "../infra/guards/exact-struct.js"
import type { ModuleId } from "./runtime/module-ids.js"
import type { QuickAccessSurface, SettingLink } from "./settings/setting-catalog.js"
import type { RuntimePosition } from "./runtime/runtime-ui-protocol-types.js"
import type { RuntimeDeliveryPolicy, RuntimeDomainDelivery, RuntimePatchContent } from "./rpc/runtime-delivery-policy.js"

/** The generic contract a module's runtime UI protocol is declared against.
 *
 *  A domain is one cursor the runtime publishes patches on. It is complete
 *  when its module states the scope, the delivery policy, the patch content,
 *  the snapshot query
 *  with its result codec and deadline tier, the patch codec, and the fold that
 *  reads the domain's view out of a snapshot or a patch. A query is a read
 *  that is not a snapshot: it has no cursor and no view. A mutation is a user
 *  action the module answers. The registry in `modules.ts` composes every
 *  protocol table from these declarations, so a module adds a domain, a
 *  query, or a mutation without editing a table; every derivation below is a
 *  pure type over the declaration, which is what keeps the tables and the
 *  client intake compile-time coupled (ARCH-PROTOCOL-010). */

/** Every snapshot result carries the position it covers. */
interface ProtocolSnapshotResult {
  readonly snapshotPosition: RuntimePosition
}

/** The background Worker serves durable history and mints no position. */
export type BackgroundSnapshotOf<Snapshot extends ProtocolSnapshotResult> = Snapshot extends unknown ? Omit<Snapshot, "snapshotPosition"> : never

export interface ProtocolSnapshotSpec<Query extends string, Input extends Schema.Struct.Fields, Snapshot extends ProtocolSnapshotResult> {
  readonly query: Query
  /** Query input fields beyond `type` and, for session scope, `sessionId`. */
  readonly input?: Input
  readonly result: Schema.Codec<Snapshot>
  /** The client deadline tier: control reads are short, output reads are sized for history. */
  readonly deadline: "control" | "output"
  /** A session-scoped domain served from durable history when the session is not live. */
  readonly background?: Schema.Codec<BackgroundSnapshotOf<Snapshot>>
}

/** How a client reads the domain's view: `null` means the domain has no view
 *  for that cursor, which for a patch is the domain's removal kind. A patch
 *  fold receives the view the client holds, so a fact-shaped patch can fold
 *  into it; a patch that carries the whole view ignores it. */
interface ProtocolViewFold<Snapshot, Patch, View> {
  snapshot(result: Snapshot): View | null
  patch(payload: Patch, current: View | undefined): View | null
  /** Why the runtime could not read the view, when the answer says so. The
   *  folds then give no view, and a client keeps the last one that it has. */
  failure?(answer: Snapshot | Patch): string | undefined
}

export interface ProtocolDomain<
  Domain extends string,
  Scope extends "session" | "workspace" | "workflow",
  Spec extends ProtocolSnapshotSpec<string, Schema.Struct.Fields, Snapshot>,
  Snapshot extends ProtocolSnapshotResult,
  Patch extends { readonly kind: string },
  View,
> {
  readonly domain: Domain
  readonly scope: Scope
  readonly delivery: RuntimeDeliveryPolicy
  /** Whether each patch states the cursor's whole value or a change; a
   *  latest-collapsible domain states a whole value. */
  readonly content: RuntimePatchContent
  readonly snapshot: Spec
  readonly patch: Schema.Codec<Patch>
  readonly view: ProtocolViewFold<Snapshot, Patch, View>
  /** The view that a client holds once `fresh` arrives over `held`, for a
   *  domain whose fresh view can know less than the held one, as after a
   *  restart of its service. The fresh view when absent. */
  settle?(held: View, fresh: View): View
  /** The view as a client may show it while the runtime does not answer.
   *  A client holds the runtime's last view through an outage; a domain
   *  whose view claims what holds right now, such as an attachment, states
   *  here what of it no reader may claim until the runtime answers again. */
  unanswered?(view: View): View
}

export type AnyProtocolDomain = ProtocolDomain<string, "session" | "workspace" | "workflow", ProtocolSnapshotSpec<string, Schema.Struct.Fields, ProtocolSnapshotResult>, ProtocolSnapshotResult, { readonly kind: string }, unknown>

/** A read the module answers that is not a domain snapshot: it carries no
 *  cursor and no session scope of its own, so a session id it needs is one of
 *  its declared input fields. */
export interface ProtocolQuery<Query extends string, Input extends Schema.Struct.Fields, Result> {
  readonly query: Query
  readonly input?: Input
  readonly result: Schema.Codec<Result>
  readonly deadline: "control" | "output"
  /** A background Worker reads durable history. With true, route directly to it.
   *  With "delegated", the live module must admit the request first. */
  readonly background?: true | "delegated"
  /** An admitted session read can use the account's already held exact totals. */
  withExactBudget?(result: Result, budget: Extract<BudgetView, { totalsLoading: false }>): Result
}

type AnyProtocolQuery = ProtocolQuery<string, Schema.Struct.Fields, unknown>

/** A user mutation the module answers. Every mutation is lossless
 *  (ARCH-PROTOCOL-020), so a declaration states no call class. */
export interface ProtocolMutation<Type extends string, Fields extends Schema.Struct.Fields, Result> {
  readonly type: Type
  readonly fields: Fields
  /** A mutation can seal its request against unrecognized launch options. */
  readonly requestSchema?: typeof exactStruct
  readonly result: Schema.Codec<Result>
  /** Closed admission answers through the module's result codec when its
   *  refusal differs from the standard { ok: false, error } result. */
  readonly refuse?: (message: string) => Result
  /** The editor host omits this mutation from its client when set. Default exposed. */
  readonly editor?: "omitted"
  /** `person` marks a person's own input, which asks a paused project for
   *  execution and so restarts an ended executor. Absent, the mutation
   *  waits for a restart that is scheduled and never schedules one. */
  readonly asker?: "person"
  /** `adopt` opens the durable chat that the request's `sessionId` names
   *  before dispatch when the chat has no message yet, because activation
   *  loads a runner only from history. */
  readonly blankChat?: "adopt"
  /** `connection` marks a mutation that a client also sends by itself on each
   *  new connection, so receiving one does not show that a person acted. */
  readonly repeats?: "connection"
}

/** Only a mutation whose request names a session can adopt its blank chat. */
type BlankChatScope<Fields extends Schema.Struct.Fields> = Schema.Struct.Type<Fields> extends { readonly sessionId: string } ? unknown : { readonly blankChat?: never }

export type AnyProtocolMutation = ProtocolMutation<string, Schema.Struct.Fields, unknown>

/** What a declarative row does when the user picks it: run a runtime command
 *  by its catalog id, or open a client surface by its id. */
export type ModuleRowAction =
  | { readonly kind: "command"; readonly id: string }
  | { readonly kind: "surface"; readonly id: string }

/** One row a module contributes to a client's intro card, status surface, or
 *  Settings.
 *  Both clients render rows from this one description, so a module states a
 *  fact once and never draws it twice. */
export interface ModuleRow {
  readonly id: string
  readonly label: string
  readonly value: string
  readonly hint?: string
  readonly tone?: "warning"
  readonly action?: ModuleRowAction
}

/** A module's label in composer chrome. The optional suffix carries separately
 *  styled status metadata and participates in the host's width calculation. */
export interface ModuleComposerStatus {
  readonly id: string
  readonly text: string
  readonly tone?: "warning" | "success"
  readonly suffix?: { readonly text: string; readonly tone?: "warning" | "success" }
  readonly action?: ModuleRowAction
}

/** The client's current view of one registry domain: the workspace view, or
 *  the foreground session's view for session scope. Undefined before the first
 *  snapshot lands and where the session has none. */
export type DomainReader = <D extends AnyProtocolDomain>(domain: D) => ProtocolDomainView<D> | undefined

/** What the usage readings of a header read. `headerStatistics` in the client
 *  core builds it from a session's totals. */
export interface HeaderStatistics {
  /** True while no total of the session is known and some still load. */
  readonly loading: boolean
  /** True while the numbers are the session's last known totals and the
   *  runtime recalculates them (PI-INTERACTION-237). */
  readonly updating: boolean
  readonly elapsedMs: number
  /** `updating` for the time, which can come from a live clock instead. */
  readonly elapsedUpdating: boolean
  readonly cost: number
  readonly billedCost: number
  readonly priceUnavailable: boolean
  /** Undefined until both the totals and the person's threshold are known. */
  readonly context: { readonly contextPercent: number; readonly contextPromptTokens: number; readonly compactionThreshold: number; readonly compactionTriggerTokens?: number | undefined } | undefined
  readonly averageGenerationTokensPerSecond: number | undefined
}

/** Everything a header reading selects from. A client fills it from the views
 *  that it already holds, so a reading starts no request (ARCH-STRUCTURE-047). */
export interface HeaderViews {
  readonly surface: "terminal" | "webview"
  /** Undefined without a session, and in a new chat that recorded no usage. */
  readonly statistics: HeaderStatistics | undefined
  /** The name of the session's project, undefined until the client knows its root. */
  readonly project: string | undefined
  /** The session's canonical execution directory, which keys the Git view. */
  readonly directory: string | undefined
  /** The branch of `directory`, absent for a detached HEAD or no repository. */
  readonly branch: string | undefined
  /** True while `branch` is the last known one and the runtime has not read
   *  the directory again. */
  readonly branchUpdating?: boolean
  /** The module views of the session that the header names. */
  readonly read: DomainReader
  /** The command that an enabled module declares under a `hostCommands` key. */
  readonly hostCommand: (key: string) => ModuleRowAction | undefined
}

/** What choosing a header reading does. `context` and `total-value` open the
 *  client's own explanation of that reading, and `link` opens an https page in
 *  the browser. */
export type HeaderReadingAction = ModuleRowAction | { readonly kind: "context" | "total-value" } | { readonly kind: "link"; readonly url: string }

/** One run of a reading's text. Only a mark takes color (PI-INTERACTION-129).
 *  `muted` dims a placeholder, which `composeHeader` alone makes, and a last
 *  known value that the runtime has not read again. */
export interface HeaderReadingPart {
  readonly text: string
  readonly tone?: "success" | "error" | "muted"
}

/** What a reading says now. */
export interface HeaderReadingValue {
  /** Drawn with one space between them. Empty when the reading has nothing to
   *  say, and then it takes no room (PI-INTERACTION-233). */
  readonly parts: readonly HeaderReadingPart[]
  /** What the header shows dimmed for a reading without parts while the person
   *  edits the header (PI-INTERACTION-232). A value that is truly zero shows
   *  zero, and an unknown one an ellipsis (PI-INTERACTION-006). */
  readonly placeholder?: string
  /** The reading in words, or the reason that `parts` is empty. */
  readonly words: string
  /** Remarks that several readings share. The header states each one once,
   *  after the last chosen reading that carries it. */
  readonly remarks?: readonly string[]
  /** What happens to the reading's value now, such as totals that are
   *  recalculated. The header states it once, on the first chosen reading that
   *  carries it. Readings give way from the end (PI-INTERACTION-233), so no
   *  such value ever shows without its state. */
  readonly state?: string
  readonly action?: HeaderReadingAction
}

/** One value that a person can choose for the header. The configuration file
 *  stores `id`, so an id never changes its meaning. */
export interface HeaderReading {
  readonly id: string
  readonly label: string
  readonly select: (views: HeaderViews) => HeaderReadingValue
}

/** Pure selectors over the module's own views. Each answers the rows for one
 *  client slot; an absent selector contributes no row to that slot. */
interface ProtocolModuleRows {
  readonly intro?: (read: DomainReader) => readonly ModuleRow[]
  readonly status?: (read: DomainReader) => readonly ModuleRow[]
  /** Each destination has one task topic in every client (ARCH-PROTOCOL-066). */
  readonly settings?: (read: DomainReader) => readonly ModuleSettingsRow[]
}

export type ModuleSettingsRow = ModuleRow & SettingLink
export type ModuleRowSlot = keyof ProtocolModuleRows

export interface ProtocolModule {
  /** Sent once by interactive clients on each ready connection and when this module becomes effective. */
  readonly projectOpen?: { readonly type: string }
  readonly id: ModuleId
  readonly domains: readonly AnyProtocolDomain[]
  readonly queries?: readonly AnyProtocolQuery[]
  readonly mutations?: readonly AnyProtocolMutation[]
  readonly rows?: ProtocolModuleRows
  readonly quickAccess?: QuickAccessSurface
  readonly composer?: { readonly status: (read: DomainReader, surface?: "terminal" | "webview") => readonly ModuleComposerStatus[] }
  /** The header readings a person can choose while the module is on. */
  readonly header?: readonly HeaderReading[]
  /** Stable host integration keys resolve to this module's command vocabulary. */
  readonly hostCommands?: readonly { readonly key: string; readonly commandId: string }[]
}

/** The literal types of the domain name, scope, query, and snapshot spec
 *  survive this call, and the snapshot and patch types are read from the
 *  codecs, so the view fold's parameters are typed by the domain's own
 *  contract rather than the loose base. */
export function defineProtocolDomain<
  const Domain extends string,
  const Scope extends "session" | "workspace" | "workflow",
  const Spec extends ProtocolSnapshotSpec<string, Schema.Struct.Fields, Snapshot>,
  Snapshot extends ProtocolSnapshotResult,
  Patch extends { readonly kind: string },
  View,
>(
  domain: ProtocolDomain<Domain, Scope, Spec, Snapshot, Patch, View> & RuntimeDomainDelivery & { readonly snapshot: { readonly result: Schema.Codec<Snapshot> } },
): ProtocolDomain<Domain, Scope, Spec, Snapshot, Patch, View> {
  return domain
}

/** Keeps the declaration's own type, as `defineProtocolDomain` does, so a
 *  declared `input` stays a required member the request type can read. */
export function defineProtocolQuery<const Q extends ProtocolQuery<string, Schema.Struct.Fields, Result>, Result>(query: Q & { readonly result: Schema.Codec<Result> }): Q {
  return query
}

export function defineProtocolMutation<const Type extends string, const Fields extends Schema.Struct.Fields, Result>(mutation: ProtocolMutation<Type, Fields, Result> & BlankChatScope<Fields>): ProtocolMutation<Type, Fields, Result> {
  return mutation
}

export function defineProtocolModule<const M extends ProtocolModule>(module: M): M {
  return module
}

/** The wire query one domain's snapshot answers: the discriminant, the session
 *  id for session scope, and the declared input fields. Distributive, so a
 *  union of domains yields a union of queries. */
export type ProtocolDomainQuery<D extends AnyProtocolDomain> = D extends unknown
  ? { readonly type: D["snapshot"]["query"] }
    & (D["scope"] extends "session" ? { readonly sessionId: string } : D["scope"] extends "workflow" ? { readonly workflowId: string } : unknown)
    & (D["snapshot"] extends { readonly input: infer Input extends Schema.Struct.Fields } ? Schema.Struct.Type<Input> : unknown)
  : never
export type ProtocolDomainSnapshot<D extends AnyProtocolDomain> = D["snapshot"]["result"]["Type"]
export type ProtocolDomainPatch<D extends AnyProtocolDomain> = D["patch"]["Type"]
export type ProtocolDomainView<D extends AnyProtocolDomain> = NonNullable<ReturnType<D["view"]["snapshot"]>>
export type ProtocolDomainOf<Modules extends readonly ProtocolModule[]> = Modules[number]["domains"][number]
type ProtocolBackgroundDomainOf<D extends AnyProtocolDomain> = Extract<D, { readonly snapshot: { readonly background: Schema.Top } }>

/** The wire request one module query answers: the discriminant and the
 *  declared input fields. Distributive over a union of queries. */
export type ProtocolQueryRequest<Q extends AnyProtocolQuery> = Q extends unknown
  ? { readonly type: Q["query"] } & (Q extends { readonly input: infer Input extends Schema.Struct.Fields } ? Schema.Struct.Type<Input> : unknown)
  : never
export type ProtocolQueryResult<Q extends AnyProtocolQuery> = Q["result"]["Type"]
/** A module that declares no queries contributes none; the conditional
 *  distributes over the registry's module union. */
type DeclaredQueries<M> = M extends { readonly queries: readonly AnyProtocolQuery[] } ? M["queries"][number] : never
export type ProtocolQueryOf<Modules extends readonly ProtocolModule[]> = DeclaredQueries<Modules[number]>

/** The wire mutation one module mutation answers: the type literal beside the declared fields. */
export type ProtocolMutationRequest<M extends AnyProtocolMutation> = M extends unknown ? { readonly type: M["type"] } & Schema.Struct.Type<M["fields"]> : never
export type ProtocolMutationResult<M extends AnyProtocolMutation> = M["result"]["Type"]
type DeclaredMutations<M> = M extends { readonly mutations: readonly AnyProtocolMutation[] } ? M["mutations"][number] : never
export type ProtocolMutationOf<Modules extends readonly ProtocolModule[]> = DeclaredMutations<Modules[number]>

/** One wire read as the registry tables see it: a domain's snapshot query
 *  beside its scope, or a module's own query. Only the discriminant survives
 *  at the type level; the request and result unions derive from the
 *  declarations themselves. */
export interface ProtocolRead<Query extends string> {
  readonly query: Query
  readonly input?: Schema.Struct.Fields
  readonly result: Schema.Codec<unknown>
  readonly deadline: "control" | "output"
  /** A session-scoped snapshot carries the session id beside its declared input. */
  readonly session: boolean
  readonly workflow?: boolean
}

/** Every domain of a registry, in registry order. */
export function protocolDomains<const Modules extends readonly ProtocolModule[]>(modules: Modules): readonly ProtocolDomainOf<Modules>[] {
  return modules.flatMap((module): readonly ProtocolDomainOf<Modules>[] => module.domains)
}

/** Every module query of a registry, in registry order. */
function protocolQueries<const Modules extends readonly ProtocolModule[]>(modules: Modules): readonly ProtocolQueryOf<Modules>[] {
  const declared: readonly ProtocolModule[] = modules
  const queries: unknown = declared.flatMap((module) => module.queries ?? [])
  // SAFETY: each module's `queries` array is exactly what `DeclaredQueries` reads from that module's literal type; the base type erases the per-module literal.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: registry composition over the base contract
  return queries as readonly ProtocolQueryOf<Modules>[]
}

/** Every module mutation of a registry, in registry order. */
export function protocolMutations<const Modules extends readonly ProtocolModule[]>(modules: Modules): readonly ProtocolMutationOf<Modules>[] {
  const declared: readonly ProtocolModule[] = modules
  const mutations: unknown = declared.flatMap((module) => module.mutations ?? [])
  // SAFETY: each module's `mutations` array is exactly what `DeclaredMutations` reads from that module's literal type; the base type erases the per-module literal.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: registry composition over the base contract
  return mutations as readonly ProtocolMutationOf<Modules>[]
}

/** Every read of a registry: each domain's snapshot query, then each module query. */
export function protocolReads<const Modules extends readonly ProtocolModule[]>(modules: Modules): readonly ProtocolRead<ProtocolDomainOf<Modules>["snapshot"]["query"] | ProtocolQueryOf<Modules>["query"]>[] {
  return [
    ...protocolDomains(modules).map((domain) => ({ ...domain.snapshot, session: domain.scope === "session", workflow: domain.scope === "workflow" })),
    ...protocolQueries(modules).map((query) => ({ ...query, session: false })),
  ]
}

/** The names of a registry's domains with one scope. */
export function protocolDomainNames<D extends AnyProtocolDomain, Scope extends "session" | "workspace" | "workflow">(domains: readonly D[], scope: Scope): readonly Extract<D, { readonly scope: Scope }>["domain"][] {
  return domains
    .filter((domain): domain is Extract<D, { readonly scope: Scope }> => domain.scope === scope)
    .map((domain) => domain.domain)
}

export type ProtocolBackgroundQueryOf<Modules extends readonly ProtocolModule[]> = Extract<ProtocolQueryOf<Modules>, { readonly background: true | "delegated" }>

/** The module queries a background Worker answers. */
export function protocolBackgroundQueries<const Modules extends readonly ProtocolModule[]>(modules: Modules): readonly ProtocolBackgroundQueryOf<Modules>[] {
  return protocolQueries(modules).filter((query): query is ProtocolBackgroundQueryOf<Modules> => query.background !== undefined)
}

/** The domains a background Worker can answer from durable history. */
export function protocolBackgroundDomains<D extends AnyProtocolDomain>(domains: readonly D[]): readonly ProtocolBackgroundDomainOf<D>[] {
  return domains.filter((domain): domain is ProtocolBackgroundDomainOf<D> => domain.snapshot.background !== undefined)
}

/** The wire codec of one read's request, typed by the registry's request union. */
export function protocolReadSchema<Request>(read: ProtocolRead<string>): Schema.Codec<Request> {
  const fields = { type: Schema.Literal(read.query), ...read.input }
  const erased: Schema.Codec<unknown> = read.session ? Schema.Struct({ ...fields, sessionId: Schema.String }) : read.workflow ? Schema.Struct({ ...fields, workflowId: Schema.String }) : Schema.Struct(fields)
  // SAFETY: the struct is built field for field from the same declaration `ProtocolDomainQuery` and `ProtocolQueryRequest` read; the compiler cannot relate a spread of runtime-conditional fields to the mapped type.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: registry-composed wire codec, checked by the registry test against the derived request type
  return erased as Schema.Codec<Request>
}

/** The wire codec of one mutation's request, typed by the registry's mutation union. */
export function protocolMutationSchema<Request>(mutation: AnyProtocolMutation): Schema.Codec<Request> {
  const request = Schema.Struct({ type: Schema.Literal(mutation.type), ...mutation.fields })
  const erased: Schema.Codec<unknown> = mutation.requestSchema ? mutation.requestSchema(request) : request
  // SAFETY: the struct is the declared fields beside the type literal, which is exactly what `ProtocolMutationRequest` reads from the declaration.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: registry-composed wire codec, checked by the registry test against the derived request type
  return erased as Schema.Codec<Request>
}

/** A table keyed by every read discriminant of `reads`. */
export function protocolQueryTable<R extends ProtocolRead<string>, Value>(reads: readonly R[], select: (read: R) => Value): { readonly [Query in R["query"]]: Value } {
  // SAFETY: one entry per read under that read's own discriminant is exactly the mapped type; `Object.fromEntries` erases the key set.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: registry-composed table
  return Object.fromEntries(reads.map((read) => [read.query, select(read)])) as { readonly [Query in R["query"]]: Value }
}

/** A table keyed by every mutation type of `mutations`. */
export function protocolMutationTable<M extends AnyProtocolMutation, Value>(mutations: readonly M[], select: (mutation: M) => Value): { readonly [Type in M["type"]]: Value } {
  // SAFETY: one entry per mutation under its own type literal is exactly the mapped type; `Object.fromEntries` erases the key set.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: registry-composed table
  return Object.fromEntries(mutations.map((mutation) => [mutation.type, select(mutation)])) as { readonly [Type in M["type"]]: Value }
}

/** A table keyed by every domain name of `domains`. */
export function protocolDomainTable<D extends AnyProtocolDomain, Value>(domains: readonly D[], select: (domain: D) => Value): { readonly [Name in D["domain"]]: Value } {
  // SAFETY: one entry per domain under its own name is exactly the mapped type; `Object.fromEntries` erases the key set.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: registry-composed table
  return Object.fromEntries(domains.map((domain) => [domain.domain, select(domain)])) as { readonly [Name in D["domain"]]: Value }
}
