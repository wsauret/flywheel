import { lazy } from "solid-js"
import { REVIEW_SURFACE } from "../../../../src/protocol/modules/review/index.js"
import type { WebModule } from "../../web-module.js"

export const reviewWeb = {
  id: "review",
  surfaces: [{ id: REVIEW_SURFACE, workspace: lazy(async () => ({ default: (await import("./workspace.js")).ReviewWorkspace })) }],
} as const satisfies WebModule
