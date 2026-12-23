import type { HandoffFact, HandoffIssue } from "./facts.js"

/** The latest output fact of one attempt, folded from its `handoff.written` and
 *  `handoff.validated` facts. */
export interface HandoffRecord {
  attemptId: string
  agentName: string
  definitionId: string
  workflowDefinitionId: string
  content?: { readonly [key: string]: unknown }
  bytes?: number
  sha256?: string
  preview?: string
  validationStatus?: "passed" | "failed"
  validationIssues: HandoffIssue[]
}

/** Advance one attempt's output with a decoded written or validation fact. */
export function reduceHandoffRecord(existing: HandoffRecord | undefined, fact: HandoffFact): HandoffRecord {
  const base = existing ?? {
    attemptId: fact.payload.attemptId,
    agentName: fact.payload.agentName,
    definitionId: fact.payload.definitionId,
    workflowDefinitionId: fact.payload.workflowDefinitionId,
    validationIssues: [],
  }

  return fact.type === "handoff.written"
    ? {
        ...base,
        content: fact.payload.content,
        bytes: fact.payload.bytes,
        sha256: fact.payload.sha256,
        preview: fact.payload.preview,
      }
    : {
        ...base,
        validationStatus: fact.payload.status,
        validationIssues: fact.payload.issues,
      }
}
