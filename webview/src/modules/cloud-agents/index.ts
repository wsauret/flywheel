import { CLOUD_AGENTS_SURFACE } from "../../../../src/protocol/modules/cloud-agents.js"
import type { WebModule } from "../../web-module.js"
import { CloudAgentsSheet } from "./sheet.js"

export const cloudAgentsWeb = {
  id: "cloud-agents",
  surfaces: [{ id: CLOUD_AGENTS_SURFACE, sheet: CloudAgentsSheet }],
} as const satisfies WebModule
