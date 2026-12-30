import type { WebModule } from "../../web-module.js"

export const definitionOverridesWeb = {
  id: "definition-overrides",
  // The query reads the definition files again. A report that changed reaches the module's status row as a patch.
  status: { what: "the overridden definitions", refresh: async (connection) => { await connection.query({ type: "definitionStalenessSnapshot" }) } },
} as const satisfies WebModule
