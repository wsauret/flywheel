import { expect, test } from "bun:test"
import { withRunsFast } from "../../../../../../src/orchestration/agent-runtime/llm/routing/serving-candidates.js"
import { modelInfo } from "../../../../../helpers/model-tier-fixtures.js"

test("a seat runs fast when any eligible route offers it", () => {
  const model = "gpt-6.1-sol"
  const account = { kind: "subscription", providerId: "chatgpt", instanceId: "account-a", spendMode: "included" } as const
  const keyed = { kind: "singleton", providerId: "openai_api", spendMode: "direct_api" } as const
  /** Which seats run fast when the two routes offer Fast as stated. */
  const runs = (offers: { readonly chatgpt: boolean; readonly api: boolean }) => {
    const attribution = (candidate: typeof account | typeof keyed, fast: boolean) => ({ candidate, wireModelId: model, dataUse: "standard" as const, resolvedModelMetadata: { ...modelInfo("openai", model, "gpt", 5, 30, "2026-04-01"), ...(fast ? { fast: {} } : {}) } })
    return withRunsFast([{ model, speed: "fast" }, { model }, { model: "lost-model", speed: "fast" }] as const, (requested) => requested === model
      ? { kind: "admitted", connectionId: "connection", model, family: "openai", candidates: [account, keyed], candidateAttributions: [attribution(account, offers.chatgpt), attribution(keyed, offers.api)] }
      : { kind: "unavailable", connectionId: "connection", model: requested, reason: "no route", missing: "offering" }).map((seat) => seat.runsFast === true)
  }
  expect(runs({ chatgpt: true, api: true })).toEqual([true, false, false])
  expect(runs({ chatgpt: true, api: false })).toEqual([true, false, false])
  expect(runs({ chatgpt: false, api: true })).toEqual([true, false, false])
  expect(runs({ chatgpt: false, api: false })).toEqual([false, false, false])
})
