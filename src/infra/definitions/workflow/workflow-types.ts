import { Schema, SchemaTransformation } from "effect"
import { ProviderRequestOptionsSchema } from "../../providers/llm/access/provider-options.js"
import { ModelSpeedSchema } from "../../providers/llm/models/model-speed.js"
import { SELECTABLE_EFFORTS } from "../../providers/llm/models/reasoning-effort.js"
import { canonicalModelId } from "../../providers/model-id.js"

export const EFFORT_VALUES = SELECTABLE_EFFORTS

export const EffortSchema = Schema.Literals(EFFORT_VALUES)

export type Effort = typeof EffortSchema.Type

// User-authored workflow and agent config (external boundary): a role with no tier config has
// no overrides.
const CanonicalModelIdSchema = Schema.String.pipe(Schema.decodeTo(
  Schema.String,
  SchemaTransformation.transform({
    decode: canonicalModelId,
    encode: canonicalModelId,
  }),
))

export const TierConfigSchema = Schema.Struct({
  model: Schema.optionalKey(CanonicalModelIdSchema.pipe(Schema.annotate({ description: "Select the model for this role: a model id, a tier (powerful, mid, or cheap), or a tier alias (opus, sonnet, haiku, pro, flash, or flash-lite)." }))),
  effort: Schema.optionalKey(EffortSchema.pipe(Schema.annotate({ description: "Select the reasoning effort for this role. Adaptive is experimental. On routes that do not support it, Flywheel uses High or the nearest supported level." }))),
  speed: Schema.optionalKey(ModelSpeedSchema.pipe(Schema.annotate({ description: "Ask for the provider's fast service (fast). Every route that does not offer it for the model answers at standard speed. Fast never changes which route or account serves a request." }))),
  provider_options: Schema.optionalKey(ProviderRequestOptionsSchema.pipe(Schema.annotate({ description: "Set provider-specific request options for this role." }))),
})

const TOOL_ACTIONS = [
  "handoff_write",
  "file_read",
  "search",
  "web_search",
  "list",
  "shell_exec",
  "file_write",
  "file_edit",
  "ask_user",
  "task_subagent",
  "ui_meta",
  "benchmark_run",
] as const

export type ToolAction = (typeof TOOL_ACTIONS)[number]
export const ToolActionSchema = Schema.Literals(TOOL_ACTIONS)
