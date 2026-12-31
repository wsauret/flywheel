import type { EffortSchema } from "../../infra/definitions/workflow/workflow-types.js"
import type { ModelSpeed } from "../../infra/providers/llm/models/model-speed.js"
import type { AccessProviderCandidate, ModelUnavailableMissing } from "../../infra/providers/llm/access/access-provider.js"
import type { RuntimeConfigExpected } from "../settings/runtime-config-protocol-types.js"

/** The one seat vocabulary: every model assignment addresses a role. The
 *  role id is open text because roles are user- and workflow-defined; the
 *  config layer owns which ids exist. */
export type ModelSelectionSlot = { kind: "role"; roleId: string }

export interface RuntimeSessionModelPlanQuery {
  readonly sessionId: string
  readonly slots: readonly ModelSelectionSlot[]
}

/** An inspection snapshot, not a request reservation or a guarantee of provider availability. Its rows state what
 *  serves, not what a write expects, so they carry no `configured` entry. */
export interface RuntimeSessionModelPlanResult {
  readonly sessionId: string
  readonly profile: { readonly persistedId: string; readonly effectiveId: string }
  readonly assignments: readonly Omit<ModelAssignmentRow, "configured">[]
  readonly plans: readonly (
    | { readonly kind: "available"; readonly model: string; readonly candidates: readonly (AccessProviderCandidate & { readonly wireModelId: string })[] }
    | { readonly kind: "unavailable"; readonly model: string; readonly reason: string; readonly missing: ModelUnavailableMissing }
  )[]
}

export type ModelSelectionEffort = typeof EffortSchema.Type

/** One role's entry in the active profile's config file, as it is written
 *  there: a model id or tier, an effort, a speed, or any of them together. */
interface ModelAssignmentEntry {
  readonly model: string | null
  readonly effort: ModelSelectionEffort | null
  readonly speed?: ModelSpeed
}

/** The profile-config entry that a model-assignment write expects for its
 *  role. Only a write that changes the config file compares it; a write to a
 *  session's role snapshot does not. */
export type ModelAssignmentExpected = RuntimeConfigExpected<ModelAssignmentEntry>

export interface ModelAssignmentPatch {
  model?: string | null
  effort?: ModelSelectionEffort | null
  /** Null removes the saved speed, which is standard speed. */
  speed?: ModelSpeed | null
}

/** Capability rank of a model within its family. `default` means the role
 *  default rather than a rank of its own. */
export type ModelTier = "default" | "powerful" | "mid" | "cheap"

export interface ModelAssignmentRow {
  slot: ModelSelectionSlot
  label: string
  model: string
  /** Absent when the model takes no effort, so no client names one for it (PI-MODEL-044). */
  effort?: ModelSelectionEffort
  /** The speed that the seat asks for. Absent is standard speed (PI-MODEL-106). */
  speed?: ModelSpeed
  /** The seat asks for Fast and at least one eligible route offers it. Every label that says fast reads this. */
  runsFast?: true
  modelSource: "explicit" | "default" | "inherited"
  matchesInheritedPair: boolean
  /** Authored model skipped by resolution. It is context, never a picker choice. */
  savedModel?: string
  /** The row's own entry in the active profile's config file. A client that
   *  writes this role states it as the write's expected value. */
  configured: ModelAssignmentExpected
}

export interface ModelOptionRow {
  slot: ModelSelectionSlot
  model: string | null
  label: string
  tier?: ModelTier
  selectable: boolean
  current?: boolean
  inherit?: boolean
  /** The efforts that the model takes. Empty when it takes none, and the row then shows no effort. */
  efforts: readonly ModelSelectionEffort[]
  /** The role's effort adjusted to the model. On a model that takes none, a save keeps the role's own effort with it,
   *  so that effort returns with the next model that takes one. */
  effort: ModelSelectionEffort
  /** The speed that the seat keeps when this row is saved without a speed. */
  speed?: ModelSpeed
  /** Present when any eligible route offers Fast, so a client shows its Fast switch for these
   *  rows alone. An inherit row has no switch: it takes the inherited speed. */
  fast?: ModelFastOffer
  /** Effective model selected by an inherit row. Display labels are presentation only. */
  inheritModel?: string
  /** This model is the role default for the slot; selecting it at the default
   *  effort clears the config entry so the seat floats with future changes. */
  roleDefault?: boolean
  reason?: string
  /** Each provider that can serve the model once, in first-appearance resolution order for this query's profile. */
  providers: readonly ModelOptionProvider[]
  /** The chain and its serving marker with Fast on. Absent when the full chain applies at both speeds. */
  fastProviders?: readonly ModelOptionProvider[]
  cost?: ModelOptionCost
  catalogProvenance?: "first-party" | "first-party-cached" | "models-dev-live" | "models-dev-archive" | "models-dev-bundled" | "static"
}

/** Dollars per million tokens. */
interface ModelOptionCost {
  input: number
  output: number
  cacheRead?: number
}

/** What a person reads about Fast before choosing it (PI-MODEL-106). */
interface ModelFastOffer {
  /** The provider's own words on speed and usage, such as "2x speed, increased usage". */
  readonly description?: string
  /** The price with Fast on. Absent when no catalog states it. */
  readonly cost?: ModelOptionCost
}

/** One provider in a model's resolution order. */
export interface ModelOptionProvider {
  /** The full name, such as "ChatGPT Subscription". */
  readonly name: string
  /** The compact name, such as "ChatGPT". */
  readonly shortName: string
  /** This provider would serve a request for the model at the moment the query ran. At most one provider of a row
   *  serves, and none does when no provider can serve the model then. */
  readonly serving: boolean
}

export interface EffortOptionRow {
  slot: ModelSelectionSlot
  effort: ModelSelectionEffort | null
  label: string
  selectable: boolean
  current?: boolean
  inherit?: boolean
}

/** Where an assignment read or write applies: the profile's defaults, one
 *  session's role snapshot, or one workflow run's settings. The workflow
 *  scope addresses the record seats of the run's declared agent records
 *  (refer to `briefAtRoleId`), and a write there is the person's choice for
 *  every agent of that record that inherits it (PI-MODEL-042). */
export type RuntimeModelAssignmentScope =
  | { readonly kind: "defaults" }
  | { readonly kind: "session"; readonly sessionId: string }
  | { readonly kind: "workflow"; readonly workflowId: string }

/** Scope for writes. The compound member applies the write to the global
 *  defaults and mirrors it into the named session's role snapshot, so the
 *  modal's "new sessions and this tab" promise is one operation with one
 *  failure envelope owned by orchestration. */
export type RuntimeModelAssignmentWriteScope =
  | RuntimeModelAssignmentScope
  | { readonly kind: "defaults-and-session"; readonly sessionId: string }

export interface RuntimeModelAssignmentsQuery {
  readonly scope: RuntimeModelAssignmentScope
  readonly slots: readonly ModelSelectionSlot[]
}

export interface RuntimeModelOptionsQuery {
  readonly scope: RuntimeModelAssignmentScope
  readonly slot: ModelSelectionSlot
}

export interface RuntimeEffortOptionsQuery {
  readonly scope: RuntimeModelAssignmentScope
  readonly slot: ModelSelectionSlot
  readonly model: string | null
}

/** One save of a seat: a model with its effort, a speed, or both. The runtime
 *  refuses a save that names neither, or an effort without its model. */
export interface RuntimeSaveModelEffortMutation {
  readonly scope: RuntimeModelAssignmentWriteScope
  readonly slot: ModelSelectionSlot
  /** Null returns the seat to what it inherits. Absent saves the speed alone, and
   *  the seat keeps the model and effort that it has or inherits. */
  readonly model?: string | null
  readonly effort?: ModelAssignmentPatch["effort"]
  /** Absent keeps the seat's speed. A save that returns a seat to what it inherits takes the inherited speed. */
  readonly speed?: ModelSpeed | "standard"
  /** The `configured` value of the row that the client showed. A save that
   *  changes the config file refuses a stale one. */
  readonly expected: ModelAssignmentExpected
}

export interface RuntimeResetModelAssignmentsMutation {
  readonly scope: RuntimeModelAssignmentWriteScope
  readonly slots: readonly ModelSelectionSlot[]
  /** The `configured` value of each row that the client showed, by role id.
   *  A reset of the config file clears only the roles that `slots` names, and
   *  compares each of them with its entry here; a role with no entry is
   *  expected to hold none. */
  readonly expected: { readonly [roleId: string]: ModelAssignmentExpected }
}

export interface RuntimeSaveModelEffortResult {
  readonly label: string
  readonly warning?: string
  /** True when a compound-scope save was mirrored into the session snapshot. */
  readonly mirrored?: boolean
}

export interface RuntimeResetModelAssignmentsResult {
  readonly rows: readonly ModelAssignmentRow[]
  /** Set when a compound-scope reset updated defaults but not the session. */
  readonly warning?: string
  /** True when a compound-scope reset was mirrored into the session snapshot. */
  readonly mirrored?: boolean
}

export interface RuntimeGlobalDefaultRolesResult {
  readonly chat?: {
    readonly model: string
    /** Absent when the model takes no effort. */
    readonly effort?: ModelSelectionEffort
    readonly speed?: ModelSpeed
    readonly runsFast?: true
  }
}
