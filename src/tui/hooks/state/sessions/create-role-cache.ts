import type { AttachedRuntimeClient } from "../../../../protocol/runtime/app-service-types.js"
import { isRolePayload, rolesCursor, type RoleAssignmentView } from "../../../../protocol/auth/role-protocol-types.js"
import { createPerSessionCache, type PerSessionReadings } from "./create-per-session-cache.js"

export type RoleCache = PerSessionReadings<RoleAssignmentView>

export function createRoleCache(deps: { appService: Pick<AttachedRuntimeClient, "query" | "subscribe" | "onLane"> }): RoleCache {
  return createPerSessionCache({
    domain: "roles",
    cursor: rolesCursor,
    client: deps.appService,
    query: (sessionIds) => deps.appService.query({ type: "roleSnapshot", sessionIds }),
    isPayload: isRolePayload,
    payloadView: (payload) => (payload.kind === "roles.updated" ? payload.roles : null),
  })
}
