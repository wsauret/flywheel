import { Schema } from "effect"
import { ModelSpeedSchema } from "./llm/models/model-speed.js"
import { ProviderRequestOptionsSchema } from "./llm/access/provider-options.js"

/** Authored role fields. Missing fields inherit the owner's current profile policy. */
export const RoleSettingEntrySchema = Schema.Struct({
  model: Schema.optionalKey(Schema.NonEmptyString),
  effort: Schema.optionalKey(Schema.NonEmptyString),
  speed: Schema.optionalKey(ModelSpeedSchema),
  providerOptions: Schema.optionalKey(ProviderRequestOptionsSchema),
})
export const RoleSettingsSchema = Schema.Record(Schema.NonEmptyString, RoleSettingEntrySchema)
export const RoleAssignmentSnapshotSchema = Schema.Struct({
  defaults: RoleSettingsSchema,
  overrides: RoleSettingsSchema,
})
