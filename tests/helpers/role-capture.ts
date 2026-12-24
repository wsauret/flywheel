import { captureProviderConnection } from "../../src/infra/providers/auth/auth-context.js"
import type { ProviderConnectionCapture } from "../../src/orchestration/agent-runtime/request/model-runtime-capture.js"
import type { FlywheelConfig } from "../../src/orchestration/config/schema/schema.js"
import { testAuthContext } from "./auth-context.js"
import { modelInfo } from "./model-tier-fixtures.js"
import { testEligibility, testProviderRegistry } from "./provider-authority.js"
import { testRuntimeConfigCapture } from "./request-tool-surface.js"

/** Exact-capture fixture for saved-setting and workflow intent tests. The routes offer Fast for the models of `fast`,
 *  and the models of `effortless` take no effort. */
export function roleCapture(models: readonly string[], profileRoles: FlywheelConfig["profiles"][string]["roles"] = {}, pending = false, fast: ReadonlySet<string> = new Set(), effortless: ReadonlySet<string> = new Set()): ProviderConnectionCapture {
  const auth = testAuthContext({ apiKeys: { openai_api: "key", anthropic_api: "key" } })
  return {
    connection: captureProviderConnection({ profileId: "default", authDir: "/scratch/auth", auth }),
    providers: testProviderRegistry(),
    eligibility: testEligibility({
      modelIds: new Set(models),
      candidateOfferings(candidate, model) {
        const family = model.startsWith("claude") ? "anthropic" : "openai"
        if (!models.includes(model) || candidate.providerId !== `${family}_api`) return []
        return [{
          candidate, wireModelId: model, dataUse: "standard",
          transport: family === "openai" ? "openai-responses" : "anthropic-messages",
          resolvedModelMetadata: { ...modelInfo(family, model, "fixture", 2, 8, "2026-10-01"), ...(effortless.has(model) ? { reasoning: false } : { reasoningEfforts: ["low", "medium", "high"] }), ...(fast.has(model) ? { fast: {} } : {}) },
        }]
      },
      accessPending: () => pending,
    }),
    runtimeConfig: { ...testRuntimeConfigCapture(), profileRoles },
    requestAdmission: async () => ({ subscriptionSpendAuthorizationFor: () => undefined }), admit: () => { throw new Error("Role selection fixture does not construct clients") },
  }
}
