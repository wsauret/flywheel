import type { ResolvedRole, ResolvedRoles } from "../../../config/roles.js"
import type { Session, RoleAssignmentSnapshot } from "../../../session/metadata/schemas.js"
import type { WorkflowMembership } from "../../../../infra/definitions/workflow/session-workflow-membership.js"
import type { RoleAssignmentView } from "../../../../protocol/auth/role-protocol-types.js"
import { activeServingSeat } from "../../../../protocol/auth/active-serving-seat.js"
import { parseBriefRoleId } from "../../../../protocol/auth/brief-role-id.js"
import type { AgentPersonas } from "../../../session/metadata/frontend-attempts.js"
import type { ProviderConnectionCapture } from "../../../agent-runtime/request/model-runtime-capture.js"
import { resolveSessionRoles } from "../../../agent-runtime/request/roles/session-roles.js"
import { withRunsFast } from "../../../agent-runtime/llm/routing/serving-candidates.js"
import { childServingSeat, roleSlot, type BriefScope } from "../../../config/models/role-selection.js"

/** Reads next-request policy without persisting resolved pairs. Missing sessions return null. */
export function createRoleAssignmentReader(deps: {
  readonly readSession: (sessionId: string) => Promise<(Pick<Session, "kind" | "roleAssignments"> & { readonly workflowMembership?: WorkflowMembership }) | null>
  readonly inheritedRoles: (workflowId: string) => Promise<RoleAssignmentSnapshot>
  readonly capture: (sessionId: string) => Promise<ProviderConnectionCapture>
  readonly personas: (sessionId: string) => Promise<AgentPersonas>
  readonly childRole: (sessionId: string) => Promise<{ readonly roleId: string; readonly briefScope?: BriefScope } | undefined>
  readonly workflowSeat: (membership: WorkflowMembership) => Promise<{ readonly briefId: string; readonly definitionId: string } | undefined>
  readonly userDataRoot: string
}): (sessionId: string) => Promise<RoleAssignmentView | null> {
  return async (sessionId) => {
    const session = await deps.readSession(sessionId)
    if (!session) return null
    if (session.kind !== "workflow-agent") {
      const child = session.kind === "subagent" ? await deps.childRole(sessionId) : undefined
      const capture = await deps.capture(sessionId)
      const roles = await resolveSessionRoles(session.roleAssignments ?? { defaults: {}, overrides: {} },
        capture, deps.userDataRoot, child === undefined ? [] : [child.roleId])
      const seat = session.kind === "subagent"
        ? child === undefined ? { roleId: "chat", selection: undefined } : childServingSeat(child.roleId, roles, child.briefScope)
        : { roleId: "chat", selection: roles.get("chat") }
      return roleAssignmentView([...roles], { roleId: seat.roleId, role: seat.selection }, capture)
    }
    if (!session.workflowMembership) throw new Error(`Workflow role membership is unavailable: ${sessionId}`)
    const inherited = await deps.inheritedRoles(session.workflowMembership.workflowId)
    const personas = await deps.personas(session.workflowMembership.workflowId)
    const capture = await deps.capture(sessionId)
    const roles = await resolveSessionRoles(session.roleAssignments ?? { defaults: {}, overrides: {} },
      capture, deps.userDataRoot,
      [...personas.values()].flatMap((persona) => persona.roles), inherited, personas)
    const seat = await deps.workflowSeat(session.workflowMembership)
    const assignments = workflowRoleAssignments(roles, personas)
    if (seat === undefined) return roleAssignmentView(assignments, undefined, capture)
    const active = activeServingSeat({ ...seat, personaRoles: personas.get(seat.definitionId)?.roles }, (id) => roles.get(id))
    return roleAssignmentView(assignments, { roleId: active.recordSeat, role: active.selection }, capture)
  }
}

/** Resolve record inheritance before reducing request selections to client entries. */
function workflowRoleAssignments(roles: ResolvedRoles, personas: AgentPersonas): readonly (readonly [string, ResolvedRole])[] {
  return [...roles].flatMap(([role, resolved]) => {
    const record = parseBriefRoleId(role)
    const assignment = record?.definitionId === undefined ? resolved : activeServingSeat({
      ...record, personaRoles: personas.get(record.definitionId)?.roles,
    }, (id) => roles.get(id)).selection
    return assignment === undefined ? [] : [[role, assignment] as const]
  })
}

/** What a client reads of the resolved roles and the serving seat: each model, effort, and speed, with the one
 *  `runsFast` reading. Provider options and authored-field metadata stay on the server. */
async function roleAssignmentView(roles: readonly (readonly [string, ResolvedRole])[], seat: { readonly roleId: string; readonly role: ResolvedRole | undefined } | undefined, capture: ProviderConnectionCapture): Promise<RoleAssignmentView> {
  const resolved = [...new Set([...roles.map(([, role]) => role), ...(seat?.role === undefined ? [] : [seat.role])])]
  const entries = await withRunsFast(resolved.map(({ model, effort, speed }) => ({ model, ...(effort === undefined ? {} : { effort }), ...(speed === undefined ? {} : { speed }) })), {
    ...capture, plan: (model) => capture.providers.selection.plan(model, capture.connection, capture.eligibility, capture.runtimeConfig.allowTrainingRoutes),
  })
  const entryOf = new Map(resolved.map((role, index) => [role, entries[index]]))
  const assignment = (role: ResolvedRole | undefined) => role === undefined ? undefined : entryOf.get(role)
  const serving = assignment(seat?.role)
  return {
    assignments: Object.fromEntries(roles.flatMap(([roleId, role]) => {
      const entry = assignment(role)
      return entry === undefined ? [] : [[roleId, entry] as const]
    })),
    ...(seat === undefined ? {} : { serving: { slot: roleSlot(seat.roleId), ...(serving === undefined ? {} : { selection: serving }) } }),
  }
}
