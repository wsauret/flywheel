import { captureProviderConnection } from "../../src/infra/providers/auth/auth-context.js"
import { accessProviderRegistry } from "../../src/orchestration/config/models/access-provider-registry.js"
import { createAccountRequests } from "../../src/orchestration/agent-runtime/llm/routing/account-requests.js"
import { createRoutingDecisions } from "../../src/orchestration/agent-runtime/llm/routing/routing-decisions.js"
import type { RuntimeToolSurfaces } from "../../src/orchestration/agent-runtime/types.js"
import { testAuthContext } from "./auth-context.js"

/** The account requests of a runner whose profile connects no account, for a test that sends no module request. */
export const noAccountRequests: RuntimeToolSurfaces["accountRequests"] = (moduleSnapshot) => {
  const connection = captureProviderConnection({ profileId: "default", authDir: "/scratch/auth", auth: testAuthContext(), subscriptionCredentials: new Map() })
  return createAccountRequests({
    providers: accessProviderRegistry(moduleSnapshot),
    connection: () => connection,
    requestAdmission: () => async () => { throw new Error("this test connects no account") },
    routing: createRoutingDecisions(),
  })
}
