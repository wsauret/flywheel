import type { TuiModule } from "../../tui-module.js"
import { createCatchUpInset } from "./inset.js"

export const catchUpTui = { id: "catch-up", transcriptInset: createCatchUpInset } as const satisfies TuiModule
