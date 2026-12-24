import type { WebModule } from "../../web-module.js"

export const definitionOverridesWeb = {
  id: "definition-overrides",
  // The query reads the definition files again. A report that changed reaches the module's status row as a patch, so
  // the answer adds no row here.
  status: async (connection) => {
    await connection.query({ type: "definitionStalenessSnapshot" })
    return []
  },
} as const satisfies WebModule
