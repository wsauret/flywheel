import { REVIEW_SURFACE } from "../../../protocol/modules/review/index.js"
import type { TuiModule } from "../../tui-module.js"

export const reviewTui = {
  id: "review",
  surfaces: [{
    id: REVIEW_SURFACE,
    foregroundChat: true,
    loadController: async () => (await import("./surface.js")).createReviewSurface,
  }],
} as const satisfies TuiModule
