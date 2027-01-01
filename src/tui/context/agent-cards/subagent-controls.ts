import { createContext, useContext } from "solid-js"
import type { RoleAssignmentView } from "../../../protocol/auth/role-protocol-types.js"
import type { RuntimeClient } from "../../../protocol/runtime/app-service-types.js"
import type { SessionDetailCache } from "../../adapters/session-detail-cache.js"

/** Cards share the viewer's held session details and the shell's dispatch. */
export interface SubagentControls {
  readonly roleView?: (sessionId: string) => RoleAssignmentView | undefined
  readonly details: Pick<SessionDetailCache, "retain" | "view">
  readonly client: Pick<RuntimeClient, "dispatch">
  readonly report: (message: string, variant: "info" | "warning" | "error") => void
}

const SubagentControlsContext = createContext<SubagentControls>()
export const SubagentControlsProvider = SubagentControlsContext.Provider

export function useSubagentControls(): SubagentControls | undefined {
  return useContext(SubagentControlsContext)
}
