import { Schema, SchemaTransformation } from "effect";
import { authProfileId } from "./auth-profile-id.js";

/** An auth profile id in a recorded fact or a message. A fact that recorded another spelling stays as written and
 *  decodes to the id. */
export const AuthProfileIdSchema = Schema.NonEmptyString.pipe(
  Schema.decode(SchemaTransformation.transform({ decode: authProfileId, encode: (id) => id })),
);
