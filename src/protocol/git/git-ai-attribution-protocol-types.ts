import type { RuntimePosition } from "../runtime/runtime-ui-protocol-types.js"

type GitAiAttributionUnavailableReason = "command-not-found" | "check-failed"

export type GitAiAttributionStatus =
  | { readonly kind: "checking" }
  | { readonly kind: "available" }
  | { readonly kind: "unavailable"; readonly reason: GitAiAttributionUnavailableReason }

export interface RuntimeGitAiAttributionSnapshotResult {
  readonly snapshotPosition: RuntimePosition
  readonly status: GitAiAttributionStatus
}

export type GitAiAttributionPatchPayload = { readonly kind: "gitAiAttribution.changed"; readonly status: GitAiAttributionStatus }

export function gitAiAttributionCursor() {
  return { scope: "workspace", domain: "gitAiAttribution" } as const
}
