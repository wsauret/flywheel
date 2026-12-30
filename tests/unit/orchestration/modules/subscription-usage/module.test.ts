import { expect, test } from "bun:test"
import { NO_MODULE_SERVICES } from "../../../../../src/infra/definitions/modules/module-service.js"
import { Schema } from "effect"
import { createRuntimeBackgroundLane, serveRuntimeBackgroundQuery } from "../../../../../src/orchestration/app-service/background/runtime-background-lane.js"
import { protocolBackgroundQueryResultSchema } from "../../../../../src/protocol/modules.js"
import { subscriptionUsageModule } from "../../../../../src/orchestration/modules/subscription-usage/module.js"
import { subscriptionUsageProtocol, subscriptionUsageStatusRows } from "../../../../../src/protocol/modules/subscription-usage.js"
import { createSubscriptionUsageProtocol } from "../../../../../src/orchestration/modules/subscription-usage/protocol.js"

test("usage declares five control reads, a settled token read, three mutations, and no live domain", () => {
  expect(subscriptionUsageProtocol.domains).toEqual([])
  expect(subscriptionUsageProtocol.queries.map(({ query, deadline }) => [query, deadline])).toEqual([["usage.metadata", "control"], ["usage.stats", "control"], ["usage.settledTokens", "output"], ["usage.accounts", "control"], ["usage.spend", "control"], ["usage.history", "control"]])
  expect(subscriptionUsageProtocol.mutations.map(({ type }) => type)).toEqual(["usage.open", "usage.refresh", "usage.apply_reset"])
  expect(subscriptionUsageModule.contributions.find((entry) => entry.domain === "commands")?.value.id).toBe("usage")
  expect(subscriptionUsageStatusRows(undefined)).toEqual([])
})

test("only live admission can delegate stats to history, and disabling usage refuses further reads", async () => {
  const request = { type: "usage.stats", sessionId: "session" } as const
  const lane = createRuntimeBackgroundLane("/scratch", { createClient: () => { throw new Error("Stats bypassed live admission") } })
  try {
    expect(await serveRuntimeBackgroundQuery(lane, request, 0)).toBeUndefined()
  } finally {
    await lane.dispose()
  }
  let enabled = true
  const forwarded: unknown[] = []
  const reading = { sessionId: request.sessionId, asOf: 1, loading: true } as const
  const runtime = createSubscriptionUsageProtocol({
    enabled: () => enabled, modules: NO_MODULE_SERVICES,
    backgroundQuery: async (query) => {
      forwarded.push(query)
      return Schema.decodeUnknownSync(protocolBackgroundQueryResultSchema<(typeof query)["type"]>(query.type))(reading)
    },
  })
  await expect(runtime.serve["usage.stats"](request)).resolves.toEqual(reading)
  enabled = false
  await expect(runtime.serve["usage.stats"](request)).rejects.toThrow("Usage is off")
  await expect(runtime.serve["usage.settledTokens"]({ ...request, type: "usage.settledTokens" })).rejects.toThrow("Usage is off")
  expect(forwarded).toEqual([request])
  await expect(runtime.serve["usage.accounts"]({ type: "usage.accounts", scope: { kind: "defaults" } })).rejects.toThrow("Usage is off")
  await expect(runtime.serve["usage.spend"]({ type: "usage.spend", scope: { kind: "defaults" } })).rejects.toThrow("Usage is off")
  await expect(runtime.serve["usage.history"]({ type: "usage.history", scope: { kind: "defaults" }, range: "24h" })).rejects.toThrow("Usage is off")
  await expect(runtime.mutate["usage.apply_reset"]({ type: "usage.apply_reset", scope: { kind: "defaults" }, sourceId: "account", authorityIncarnation: "authority", revision: 1, redeemRequestId: "request" })).resolves.toEqual({ kind: "stale" })
  await expect(runtime.mutate["usage.open"]({ type: "usage.open", scope: { kind: "defaults" } })).resolves.toEqual({ ok: false, error: "Usage is off" })
  await expect(runtime.mutate["usage.refresh"]({ type: "usage.refresh", scope: { kind: "defaults" } })).resolves.toEqual({ ok: false, error: "Usage is off" })
})
