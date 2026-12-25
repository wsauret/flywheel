import { Schema } from "effect"
import { defineFact } from "../../../infra/substrate/facts/event-registry.js"

/** What pays for a model in a chat: a subscription with its included or allowed paid use, or a key or an account that
 *  is billed for each request. */
const ModelPayerSchema = Schema.Literals(["subscription", "key"])
export type ModelPayer = typeof ModelPayerSchema.Type

/** Who pays for one model in a root chat and in the agents that it started, on the chat's session aggregate
 *  (PI-MODEL-114). It is recorded when the payer changes, beside the line that says so, and once without a line when a
 *  subscription serves the model there for the first time. `since` is the time at which the request that proved the
 *  payer chose its route. The project's runtime is the only producer, and only the newest fact of a model applies. */
export const ChatModelPayerRecordedFactSchema = defineFact({
  type: "chat.model_payer.recorded",
  version: 1,
  actor: Schema.Literal("flywheel"),
  payload: Schema.Struct({
    model: Schema.NonEmptyString,
    payer: ModelPayerSchema,
    since: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
})

export const ChatModelPayerFactSchemas = [ChatModelPayerRecordedFactSchema] as const
export type ChatModelPayerRecordedFact = typeof ChatModelPayerRecordedFactSchema.Type
