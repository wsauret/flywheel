import { CONTEXT_VIEW_SURFACE } from "../../../../src/protocol/modules/context-view.js"
import type { WebModule } from "../../web-module.js"
import { ContextSheet } from "./sheet.js"

export const contextViewWeb = {
  id: "context-view",
  surfaces: [{ id: CONTEXT_VIEW_SURFACE, sheet: ContextSheet }],
} as const satisfies WebModule