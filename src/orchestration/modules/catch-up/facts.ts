import { Schema } from "effect"
import { createFactParser, defineFact, factTypes } from "../../../infra/substrate/facts/event-registry.js"
import { CatchUpAnchorSchema, CatchUpContentSchema } from "../../../protocol/modules/catch-up/index.js"

const Position = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** The state of a session's catch-up, on the session's aggregate. Only the newest fact of each type applies. A message
 *  of the person after `through` ends a written catch-up with no further fact. */
export const CatchUpFactSchemas = [
  /** The last client that was at the session left it, or the project closed. */
  defineFact({ type: "catch_up.left", version: 1, actor: Schema.Literal("user"), payload: Schema.Struct({}) }),
  /** A catch-up of everything after `since` and through the store position `through`. */
  defineFact({
    type: "catch_up.written", version: 1, actor: Schema.Literal("flywheel"),
    payload: Schema.Struct({ id: Schema.NonEmptyString, through: Position, since: Schema.Number, anchor: CatchUpAnchorSchema, content: CatchUpContentSchema }),
  }),
  /** No catch-up through `through`: the agent's messages already cover the absence, or the one attempt failed. It also
   *  ends a catch-up that was written before it. */
  defineFact({
    type: "catch_up.declined", version: 1, actor: Schema.Literal("flywheel"),
    payload: Schema.Struct({ through: Position, reason: Schema.Literals(["covered", "failed"]) }),
  }),
  /** The person dismissed the catch-up `id`, or ended it with a message that the runtime holds until the agent takes it
   *  up. The next one starts here. */
  defineFact({ type: "catch_up.dismissed", version: 1, actor: Schema.Literal("user"), payload: Schema.Struct({ id: Schema.NonEmptyString }) }),
] as const

export const CATCH_UP_FACT_TYPES: readonly string[] = [...factTypes(CatchUpFactSchemas)]
export type CatchUpFact = (typeof CatchUpFactSchemas)[number]["Type"]
export type CatchUpWritten = Extract<CatchUpFact, { type: "catch_up.written" }>["payload"]
export const parseCatchUpFact = createFactParser(CatchUpFactSchemas)<CatchUpFact>
