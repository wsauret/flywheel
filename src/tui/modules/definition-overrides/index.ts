import type { TuiModule } from "../../tui-module.js"

export const definitionOverridesTui = {
  id: "definition-overrides",
  // The query reads the definition files again. A report that changed reaches the module's status row as a patch, so
  // the answer adds no row here.
  status: async ({ client }) => {
    await client.query({ type: "definitionStalenessSnapshot" })
    return []
  },
} as const satisfies TuiModule
