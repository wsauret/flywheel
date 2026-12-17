import type { TuiModule } from "../../tui-module.js"

export const bashTui = {
  id: "bash",
  runShell: (client, sessionId, command) => client.dispatch({ type: "bash.run", sessionId, command }),
} as const satisfies TuiModule
