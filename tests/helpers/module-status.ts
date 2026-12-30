import type { ModuleSlots } from "../../src/tui/hooks/overlays/create-module-slots.js"

/** What a Status without any module row follows. */
export const NO_MODULE_STATUS: ReturnType<ModuleSlots["followStatus"]> = { rows: () => [], reading: () => undefined, retry: () => {} }
