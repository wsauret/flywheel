import { CONTEXT_VIEW_SURFACE } from "../../../protocol/modules/context-view.js"
import type { TuiModule } from "../../tui-module.js"

export const contextViewTui = {
  id: "context-view",
  surfaces: [{ id: CONTEXT_VIEW_SURFACE, foregroundChat: true, loadController: async () => (await import("./surface.js")).createContextViewSurface }],
} as const satisfies TuiModule
