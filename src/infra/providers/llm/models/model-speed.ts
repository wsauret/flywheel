import { Schema } from "effect";

/** The speed that a role asks for beside its model and effort (PI-MODEL-106). Standard speed has no value of its own:
 *  a role, a request, or a stored record without a speed is standard. */
export const ModelSpeedSchema = Schema.Literal("fast");
export type ModelSpeed = typeof ModelSpeedSchema.Type;
