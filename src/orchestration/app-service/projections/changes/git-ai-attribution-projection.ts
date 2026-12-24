import type { GitAiAttributionService } from "../../../agent-runtime/git-ai-attribution-service.js"
import { gitAiAttributionCursor, type GitAiAttributionStatus } from "../../../../protocol/git/git-ai-attribution-protocol-types.js"
import type { RuntimeUiPatchInput } from "../../../../protocol/runtime/runtime-ui-protocol-types.js"

export interface GitAiAttributionProjection {
  view(): GitAiAttributionStatus
  check(): Promise<GitAiAttributionStatus>
  dispose(): void
}

export function createGitAiAttributionProjection(options: { readonly service: GitAiAttributionService; readonly publish: (patch: RuntimeUiPatchInput) => void }): GitAiAttributionProjection {
  const service = options.service
  let view: GitAiAttributionStatus = service.status()
  const unsubscribe = service.subscribe((status) => {
    view = status
    options.publish({ cursor: gitAiAttributionCursor(), payload: { kind: "gitAiAttribution.changed", status } })
  })
  return Object.freeze({ view: () => view, check: () => service.checkAvailability(), dispose: unsubscribe })
}
