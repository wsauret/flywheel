export class SessionForkRefusal extends Error {}

/** A child publication lost every attempt to concurrent changes of a parent.
 *  The parent still exists and nothing was written, so a caller that holds
 *  accepted work keeps it for a later safe point instead of failing it. */
export class ParentPublicationContendedError extends Error {
  override readonly name = "ParentPublicationContendedError"
}

/** A workflow publication whose binding names no chat conversation: the
 *  parent is missing, is not a chat, or holds another conversation. The
 *  message is the refusal a launch reports. */
export class WorkflowParentRefusal extends Error {
  override readonly name = "WorkflowParentRefusal"
}
