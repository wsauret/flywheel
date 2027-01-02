import { lazy } from "solid-js"
import { REVIEW_SURFACE } from "../../../../src/protocol/modules/review/index.js"
import type { WebModule } from "../../web-module.js"
import { ReviewTotalsRow } from "./totals-row.js"

export const reviewWeb = {
  id: "review",
  composerRow: ReviewTotalsRow,
  surfaces: [{ id: REVIEW_SURFACE, workspace: lazy(async () => ({ default: (await import("./workspace.js")).ReviewWorkspace })) }],
} as const satisfies WebModule
