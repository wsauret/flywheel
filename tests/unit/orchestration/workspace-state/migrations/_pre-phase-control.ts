/** Workflow control as the last build before phases compiled it, and the
 *  control history that the legacy fixtures drove on it. The fixtures stage
 *  these rows and compute only the recorded identity from the current
 *  definitions. The base build (301e51b8b) froze the rows in
 *  `golden/pre-phase-controls.json`: the compile of each shipped workflow and
 *  of the `dual-bind` project file, and two driven histories. Remove together
 *  with the reader of version 10 control. */

import { Schema } from "effect"
import type { EventPayload } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { WorkflowControlV10Schema } from "../../../../../src/workflows/control-facts/historical-codecs.js"
import type { DefinitionIdentity } from "../../../../../src/workflows/control-facts/definition-identity.js"
import frozen from "./golden/pre-phase-controls.json"

/** Control in the shape the last build before phases recorded. */
export type PrePhaseControl = typeof WorkflowControlV10Schema.Type

/** One fact of a frozen control history, as that build stored it. */
export interface PrePhaseFact {
  readonly type: string
  readonly version: number
  readonly payload: EventPayload
}

/** A driven control history: the facts after the root, and the control
 *  that the facts commit. */
export interface PrePhaseHistory {
  readonly facts: readonly PrePhaseFact[]
  readonly final: PrePhaseControl
}

const decodeControl = Schema.decodeUnknownSync(WorkflowControlV10Schema, { onExcessProperty: "error" })

/** The control that the last build before phases compiled for `workflowId`,
 *  under `definitionIdentity`. Throws for a workflow that the frozen rows do
 *  not hold. */
export function prePhaseControl(workflowId: string, definitionIdentity: DefinitionIdentity): PrePhaseControl {
  const control = Object.entries(frozen.controls).find(([id]) => id === workflowId)?.[1]
  if (control === undefined) throw new Error(`The frozen pre-phase controls hold no workflow ${workflowId}`)
  return decodeControl({ ...control, definitionIdentity })
}

/** The frozen history `name`, whose final control takes
 *  `definitionIdentity`: `catalog`, which the skill-catalog fixture drove on
 *  the implement control with legacy ids and an authored follow-up, or
 *  `rename`, which the pre-rename fixture drove on the retired implement
 *  control with an authored follow-up. */
export function prePhaseHistory(name: keyof typeof frozen.histories, definitionIdentity: DefinitionIdentity): PrePhaseHistory {
  const { facts, final } = frozen.histories[name]
  return { facts, final: decodeControl({ ...final, definitionIdentity }) }
}

/** The initialized root of `control` at version 10, as the last build
 *  before phases built it: the root counts itself in `aggregateSeq`. */
export function prePhaseRoot(control: PrePhaseControl): PrePhaseFact & { readonly payload: { readonly control: PrePhaseControl } } {
  return { type: "workflow.control.initialized", version: 10, payload: { control: { ...control, aggregateSeq: control.aggregateSeq + 1 } } }
}
