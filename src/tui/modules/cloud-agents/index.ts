import { CLOUD_AGENTS_SURFACE } from "../../../protocol/modules/cloud-agents.js"
import type { TuiModule } from "../../tui-module.js"

export const cloudAgentsTui = {
  id: "cloud-agents",
  surfaces: [{ id: CLOUD_AGENTS_SURFACE, loadController: async () => (await import("./surface.js")).createCloudAgentsSurface }],
} as const satisfies TuiModule
