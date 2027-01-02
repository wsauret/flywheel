import { Schema } from "effect";

/** Why Flywheel sent a request beside the conversation's own turns, in the order that readings list the kinds. This is
 *  the one list: a request's audit record, its usage record, and Stats all name a purpose from here. A request of the
 *  conversation itself has no purpose. */
export const REQUEST_PURPOSES = ["compaction", "session-title", "learning-review", "side-call", "script-call", "catch-up-summary"] as const;
export type RequestPurpose = (typeof REQUEST_PURPOSES)[number];
export const RequestPurposeSchema = Schema.Literals(REQUEST_PURPOSES);
