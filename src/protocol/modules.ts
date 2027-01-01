import { reviewProtocol } from "./modules/review/index.js"
import { remoteProtocol } from "./modules/remote.js"
import { SETTINGS_INDEX } from "./settings/setting-catalog.js"
import { bashProtocol } from "./modules/bash.js"
import { cloudAgentsProtocol } from "./modules/cloud-agents.js"
import { bugReportsProtocol } from "./modules/bug-reports.js"
import { sideQuestionProtocol } from "./modules/side-question.js"
import { subscriptionUsageProtocol } from "./modules/subscription-usage.js"
import { triggersProtocol } from "./modules/triggers.js"
import type { BudgetView } from "./session/budget-protocol-types.js"
import type { ModuleId } from "./runtime/module-ids.js"
import type { Schema } from "effect"
import { contextViewProtocol } from "./modules/context-view.js"
import { definitionOverridesProtocol } from "./modules/definition-overrides.js"
import { experimentsProtocol } from "./modules/experiments.js"
import { githubStatusProtocol } from "./modules/github-status.js"
import { mcpProtocol } from "./modules/mcp.js"
import { papercutsProtocol } from "./modules/papercuts.js"
import { persistentProtocol } from "./modules/persistent-mode.js"
import { projectNotificationsProtocol } from "./modules/project-notifications.js"
import { reclaimStorageProtocol } from "./modules/reclaim-storage.js"
import { subagentsProtocol } from "./modules/subagents.js"
import { workflowsProtocol } from "./modules/workflows.js"
import {
  protocolBackgroundDomains,
  protocolBackgroundQueries,
  protocolDomainNames,
  protocolDomains,
  type ModuleComposerStatus,
  protocolMutations,
  protocolMutationSchema,
  protocolReads,
  protocolReadSchema,
  type BackgroundSnapshotOf,
  type DomainReader,
  type ModuleRow,
  type ModuleRowSlot,
  type ModuleSettingsRow,
  type ProtocolBackgroundQueryOf,
  type ProtocolDomainOf,
  type ProtocolDomainPatch,
  type ProtocolDomainQuery,
  type ProtocolDomainSnapshot,
  type ProtocolDomainView,
  type ProtocolModule,
  type ProtocolMutationOf,
  type ProtocolMutationRequest,
  type ProtocolMutationResult,
  type ProtocolQueryOf,
  type ProtocolQueryRequest,
  type ProtocolQueryResult,
} from "./protocol-module.js"

/** The one registry of module runtime UI contracts in the protocol layer. The
 *  cursor schemas, delivery policies, query, mutation, and patch unions,
 *  result codecs, deadline and call-policy tiers, client intake bindings,
 *  editor coverage, and the client slot rows all compose from it, so a
 *  module declares a domain, a query, or a mutation once, in its protocol home.
 *
 *  Its value-import closure is pure schema: the module homes name no
 *  orchestration path and reach no Bun API, which is what lets a Node-hosted
 *  editor extension and a browser hold the whole contract (ARCH-PROTOCOL-033). */
export const PROTOCOL_MODULES = [bashProtocol, bugReportsProtocol, cloudAgentsProtocol, contextViewProtocol, definitionOverridesProtocol, experimentsProtocol, githubStatusProtocol, mcpProtocol, papercutsProtocol, persistentProtocol, projectNotificationsProtocol, reclaimStorageProtocol, remoteProtocol, reviewProtocol, sideQuestionProtocol, subagentsProtocol, subscriptionUsageProtocol, triggersProtocol, workflowsProtocol] as const satisfies readonly ProtocolModule[]

/** A contract the registry holds; the runtime serves no other. */
export type ProtocolRegistryModule = (typeof PROTOCOL_MODULES)[number]
export type ProtocolModuleDomain = ProtocolDomainOf<typeof PROTOCOL_MODULES>
export type ProtocolModuleDomainName = ProtocolModuleDomain["domain"]
export type ProtocolModuleEntry<Name extends ProtocolModuleDomainName> = Extract<ProtocolModuleDomain, { readonly domain: Name }>
export type ProtocolModuleSessionDomain = Extract<ProtocolModuleDomain, { readonly scope: "session" }>["domain"]
export type ProtocolModuleWorkspaceDomain = Extract<ProtocolModuleDomain, { readonly scope: "workspace" }>["domain"]
export type ProtocolModuleWorkflowDomain = Extract<ProtocolModuleDomain, { readonly scope: "workflow" }>["domain"]
type ProtocolModuleQueryDeclaration = ProtocolQueryOf<typeof PROTOCOL_MODULES>
type ProtocolBackgroundQueryDeclaration = ProtocolBackgroundQueryOf<typeof PROTOCOL_MODULES>
type ProtocolModuleMutationDeclaration = ProtocolMutationOf<typeof PROTOCOL_MODULES>
/** Every read a module answers: each domain's snapshot and each module query. */
export type ProtocolModuleQuery = ProtocolDomainQuery<ProtocolModuleDomain> | ProtocolQueryRequest<ProtocolModuleQueryDeclaration>
export type ProtocolModuleQueryType = ProtocolModuleQuery["type"]
export type ProtocolModuleQueryResult<Type extends ProtocolModuleQueryType> =
  Type extends ProtocolModuleDomain["snapshot"]["query"] ? ProtocolDomainSnapshot<Extract<ProtocolModuleDomain, { readonly snapshot: { readonly query: Type } }>>
    : ProtocolQueryResult<Extract<ProtocolModuleQueryDeclaration, { readonly query: Type }>>
/** A module query that a background Worker answers from durable history. */
export type ProtocolBackgroundQuery = ProtocolQueryRequest<ProtocolBackgroundQueryDeclaration>
export type ProtocolBackgroundQueryResult<Type extends ProtocolBackgroundQuery["type"]> = ProtocolQueryResult<Extract<ProtocolBackgroundQueryDeclaration, { readonly query: Type }>>
export type ProtocolModuleMutation = ProtocolMutationRequest<ProtocolModuleMutationDeclaration>
export type ProtocolModuleMutationType = ProtocolModuleMutation["type"]
export type ProtocolModuleMutationResult<Type extends ProtocolModuleMutationType> = ProtocolMutationResult<Extract<ProtocolModuleMutationDeclaration, { readonly type: Type }>>
export type ProtocolModulePatchPayload = ProtocolDomainPatch<ProtocolModuleDomain>
export type ProtocolModuleView<Domain extends ProtocolModuleDomainName> = ProtocolDomainView<ProtocolModuleEntry<Domain>>
export type ProtocolBackgroundDomain = Extract<ProtocolModuleDomain, { readonly snapshot: { readonly background: Schema.Top } }>["domain"]
export type ProtocolBackgroundSnapshot<Domain extends ProtocolBackgroundDomain> = BackgroundSnapshotOf<ProtocolDomainSnapshot<ProtocolModuleEntry<Domain>>>

export const PROTOCOL_MODULE_DOMAINS = protocolDomains(PROTOCOL_MODULES)
export const PROTOCOL_MODULE_SESSION_DOMAINS = protocolDomainNames(PROTOCOL_MODULE_DOMAINS, "session")
export const PROTOCOL_MODULE_WORKSPACE_DOMAINS = protocolDomainNames(PROTOCOL_MODULE_DOMAINS, "workspace")
export const PROTOCOL_MODULE_WORKFLOW_DOMAINS = protocolDomainNames(PROTOCOL_MODULE_DOMAINS, "workflow")
/** Every read the registry answers, keyed by discriminant in every read table. */
export const PROTOCOL_MODULE_READS = protocolReads(PROTOCOL_MODULES)
export const PROTOCOL_MODULE_MUTATIONS = protocolMutations(PROTOCOL_MODULES)
/** Each module's project-open request, sent by interactive clients only. */
export const PROJECT_OPEN_MUTATIONS = PROTOCOL_MODULES.flatMap(module =>
  "projectOpen" in module ? [{ id: module.id, projectOpen: module.projectOpen }] : [],
)
const BACKGROUND_DOMAINS = protocolBackgroundDomains(PROTOCOL_MODULE_DOMAINS)
export const PROTOCOL_BACKGROUND_DOMAINS: readonly ProtocolBackgroundDomain[] = BACKGROUND_DOMAINS.map((domain) => domain.domain)

const BACKGROUND_QUERIES: ReadonlyMap<string, ProtocolBackgroundQueryDeclaration> = new Map(protocolBackgroundQueries(PROTOCOL_MODULES).map((query) => [query.query, query]))

const DOMAINS_BY_NAME: ReadonlyMap<string, ProtocolModuleDomain> = new Map(PROTOCOL_MODULE_DOMAINS.map((domain) => [domain.domain, domain]))
const READS_BY_QUERY: ReadonlySet<string> = new Set(PROTOCOL_MODULE_READS.map((read) => read.query))
const MUTATIONS_BY_TYPE: ReadonlyMap<string, ProtocolModuleMutationDeclaration> = new Map(PROTOCOL_MODULE_MUTATIONS.map((mutation) => [mutation.type, mutation]))

export function isProtocolModuleDomain(domain: string): domain is ProtocolModuleDomainName {
  return DOMAINS_BY_NAME.has(domain)
}

export function isProtocolModuleQuery(query: { readonly type: string }): query is ProtocolModuleQuery {
  return READS_BY_QUERY.has(query.type)
}

type BudgetedQuery = ProtocolQueryRequest<Extract<ProtocolBackgroundQueryDeclaration, { withExactBudget: unknown }>>

/** Whether the module uses exact account totals in its background answer. */
export function isBudgetedModuleQuery(request: { readonly type: string }): request is BudgetedQuery {
  const declaration = BACKGROUND_QUERIES.get(request.type)
  return !!declaration && "withExactBudget" in declaration
}

/** Apply the module's own overlay only after its normal query has succeeded. */
export function withModuleBudget(request: BudgetedQuery, result: ProtocolModuleQueryResult<BudgetedQuery["type"]>, budget: Extract<BudgetView, { totalsLoading: false }>) {
  const declaration = BACKGROUND_QUERIES.get(request.type)
  return declaration && "withExactBudget" in declaration ? declaration.withExactBudget(result, budget) : result
}

/** Only direct reads may bypass the live module's admission check. */
export function isProtocolBackgroundQuery(query: { readonly type: string }): query is ProtocolQueryRequest<Extract<ProtocolBackgroundQueryDeclaration, { readonly background: true }>> {
  return BACKGROUND_QUERIES.get(query.type)?.background === true
}

export function isProtocolModuleMutation(mutation: { readonly type: string }): mutation is ProtocolModuleMutation {
  return MUTATIONS_BY_TYPE.has(mutation.type)
}

/** Who asks a paused project for execution with a module mutation, as its declaration states. */
export function moduleMutationAsker(mutation: { readonly type: string }): "person" | undefined {
  return MUTATIONS_BY_TYPE.get(mutation.type)?.asker
}

/** Whether a module mutation adopts the blank chat its `sessionId` names before dispatch. */
export function adoptsBlankChat(mutation: { readonly type: string }): mutation is Extract<ProtocolModuleMutation, { readonly sessionId: string }> {
  return MUTATIONS_BY_TYPE.get(mutation.type)?.blankChat === "adopt"
}

/** Whether a client also sends a module mutation by itself on each new connection. */
export function repeatsOnConnection(mutation: { readonly type: string }): boolean {
  return MUTATIONS_BY_TYPE.get(mutation.type)?.repeats === "connection"
}

/** A refused mutation keeps the result shape its module declares. */
export function moduleMutationRefusal(mutation: { readonly type: string }, message: string): ProtocolMutationResult<ProtocolModuleMutationDeclaration> | undefined {
  return MUTATIONS_BY_TYPE.get(mutation.type)?.refuse?.(message)
}

/** The wire codecs of every module read and mutation, typed by the unions the registry derives. */
export const PROTOCOL_MODULE_QUERY_SCHEMAS: readonly Schema.Codec<ProtocolModuleQuery>[] = PROTOCOL_MODULE_READS.map((read) => protocolReadSchema<ProtocolModuleQuery>(read))
export const PROTOCOL_BACKGROUND_QUERY_SCHEMAS: readonly Schema.Codec<ProtocolBackgroundQuery>[] = PROTOCOL_MODULE_READS.filter((read) => BACKGROUND_QUERIES.has(read.query)).map((read) => protocolReadSchema<ProtocolBackgroundQuery>(read))
export const PROTOCOL_MODULE_MUTATION_SCHEMAS: readonly Schema.Codec<ProtocolModuleMutation>[] = PROTOCOL_MODULE_MUTATIONS.map((mutation) => protocolMutationSchema<ProtocolModuleMutation>(mutation))

export function protocolDomain(domain: ProtocolModuleDomainName): ProtocolModuleDomain {
  const found = DOMAINS_BY_NAME.get(domain)
  if (!found) throw new Error(`No protocol module declares the ${domain} domain`)
  return found
}

/** The codec the background Worker's answer for `domain` decodes with. */
export function protocolBackgroundSchema<Domain extends ProtocolBackgroundDomain>(domain: Domain): Schema.Codec<ProtocolBackgroundSnapshot<Domain>> {
  const found = BACKGROUND_DOMAINS.find((candidate) => candidate.domain === domain)
  if (!found) throw new Error(`The ${domain} domain declares no background snapshot`)
  // SAFETY: the entry found under `domain` declared this codec, and `ProtocolBackgroundSnapshot` is that entry's declared background type; the search erases the per-domain correlation.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: registry lookup by domain name
  const erased: Schema.Codec<unknown> = found.snapshot.background
  // SAFETY: the domain lookup above selected this codec; the registry erases its domain/type correlation.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: registry correlation is erased by the domain lookup
  return erased as Schema.Codec<ProtocolBackgroundSnapshot<Domain>>
}

/** The codec the background Worker's answer to a query of `type` decodes with. */
export function protocolBackgroundQueryResultSchema<Type extends ProtocolBackgroundQuery["type"]>(type: Type): Schema.Codec<ProtocolBackgroundQueryResult<Type>> {
  const found = BACKGROUND_QUERIES.get(type)
  if (!found) throw new Error(`No protocol module declares the background query ${type}`)
  const erased: Schema.Codec<unknown> = found.result
  // SAFETY: the declaration found under `type` declared this codec for that query's result; the lookup erases the per-query correlation.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: registry lookup by query discriminant
  return erased as Schema.Codec<ProtocolBackgroundQueryResult<Type>>
}

/** The rows every enabled module contributes to one client slot, in registry
 *  order, read through the client's own views. An `enabled` of undefined is
 *  an unknown selection and hides no module. */
export function moduleRows(slot: "settings", read: DomainReader, enabled?: readonly ModuleId[], modules?: readonly ProtocolModule[]): readonly ModuleSettingsRow[]
export function moduleRows(slot: ModuleRowSlot, read: DomainReader, enabled?: readonly ModuleId[], modules?: readonly ProtocolModule[]): readonly ModuleRow[]
export function moduleRows(slot: ModuleRowSlot, read: DomainReader, enabled?: readonly ModuleId[], modules: readonly ProtocolModule[] = PROTOCOL_MODULES): readonly ModuleRow[] {
  return modules.flatMap((module) => enabled === undefined || enabled.includes(module.id) ? module.rows?.[slot]?.(read) ?? [] : [])
}

/** The ordered shortcuts on the Settings index, excluding reports from disabled modules. */
export function settingQuickAccess(enabled: readonly ModuleId[]) {
  const reports = PROTOCOL_MODULES.flatMap(module => "quickAccess" in module && enabled.includes(module.id) ? [module.quickAccess] : [])
  return [...reports, ...SETTINGS_INDEX.screens]
}

/** The snapshot query of one domain. A session-scoped domain needs the session id. */
export function protocolModuleQuery(domain: ProtocolModuleDomain, ownerId: string | undefined): ProtocolDomainQuery<ProtocolModuleDomain> {
  if (domain.scope === "workspace") return { type: domain.snapshot.query }
  if (ownerId === undefined) throw new Error(`The ${domain.domain} domain requires its ${domain.scope} id`)
  return domain.scope === "workflow" ? { type: domain.snapshot.query, workflowId: ownerId } : { type: domain.snapshot.query, sessionId: ownerId }
}

/** Declarative composer labels of the enabled modules, in registry order,
 *  after the kernel's connection reading. */
export function moduleComposerStatus(read: DomainReader, enabled?: readonly ModuleId[], surface: "terminal" | "webview" = "terminal", modules: readonly ProtocolModule[] = PROTOCOL_MODULES): readonly ModuleComposerStatus[] {
  return modules.flatMap((module) => enabled === undefined || enabled.includes(module.id) ? module.composer?.status(read, surface) ?? [] : [])
}

/** Resolves one host integration to its declared module command. A missing or
 *  duplicate key is a catalog defect; runtime selection still owns admission. */
export function moduleHostCommand(key: string, modules: readonly ProtocolModule[] = PROTOCOL_MODULES): string {
  const matches = modules.flatMap((module) => module.hostCommands ?? []).filter((entry) => entry.key === key)
  const match = matches[0]
  if (matches.length !== 1 || !match) throw new Error(`Host command '${key}' requires one module declaration, found ${matches.length}`)
  return match.commandId
}
