import { createSignal } from "solid-js"
import type { FrontendMutation, MutationResult } from "../../../../src/protocol/runtime/app-service-types.js"
import { MCP_DESCRIPTION_FIELD, mcpDescriptionProblem, mcpRemovalConfirmation, type McpClientAction, type McpEnabledAction, type McpStatusRow } from "../../../../src/protocol/modules/mcp.js"
import type { ConfirmRequest, PromptRequest } from "../../app/client-context.js"
import type { ClientActions } from "../../client/actions.js"
import { actionKey } from "../../client/action-key.js"

type McpMutation = Extract<FrontendMutation, { readonly type: `mcp.${string}` }>
interface McpMutationClient {
  readonly actions: Pick<ClientActions, "run" | "working">
  readonly dispatch: (mutation: McpMutation) => Promise<MutationResult<McpMutation>>
  readonly confirm: (request: ConfirmRequest, signal: AbortSignal) => Promise<boolean>
  readonly prompt: (request: PromptRequest, signal: AbortSignal) => Promise<string | undefined>
  /** The name of the project that a reviewed removal applies to. */
  readonly project: () => string
  readonly report: (severity: "info" | "warning", message: string) => void
}

/** Owns reviewed actions for one sheet lifetime. State changes arrive only through protocol publications. */
export function createMcpMutation(client: McpMutationClient, active: () => boolean, signal: AbortSignal) {
  const admitted = () => !signal.aborted && active()
  const serverKey = (name: string) => actionKey("mcp.server", name)
  const connectorsKey = actionKey("mcp.claudeAiConnectors")
  /** Runs one action under its key. An action that asks the person first gives its mutation from the answer, or nothing
   *  when they decline, and holds the key while it asks. */
  const [asking, setAsking] = createSignal<string | undefined>()
  const run = async (key: string, action: McpMutation | (() => Promise<McpMutation | undefined>)): Promise<void> => {
    if (!admitted()) return
    await client.actions.run(key, async () => {
      let mutation: McpMutation | undefined
      try {
        // One question is open at a time, because the dialog is modal.
        if (typeof action === "function") setAsking(key)
        mutation = typeof action === "function" ? await action() : action
      } catch {
        return
      } finally {
        setAsking(undefined)
      }
      if (mutation === undefined || !admitted()) return
      try {
        const result = await client.dispatch(mutation)
        if (!admitted()) return
        if (!result.ok) client.report("warning", result.error)
        else if ("warning" in result && result.warning !== undefined) client.report("warning", result.warning)
        else if (mutation.type === "mcp.authenticate") client.report("info", `${mutation.server} authenticated.`)
        else if (mutation.type === "mcp.reconnect") client.report("info", `${mutation.server} connected.`)
      } catch {
        if (admitted()) client.report("warning", "Flywheel could not complete the MCP action. Check the server status and try again.")
      }
    })
  }
  return {
    working: (name: string) => client.actions.working(serverKey(name)),
    /** True while the change of this server is on its way, and not while the person still answers its question. */
    sending: (name: string) => client.actions.working(serverKey(name)) && asking() !== serverKey(name),
    claudeAiConnectorsWorking: () => client.actions.working(connectorsKey),
    claudeAiConnectors: (enabled: boolean) => run(connectorsKey, { type: "mcp.setClaudeAiConnectors", enabled }),
    authenticate: (row: McpStatusRow) => run(serverKey(row.name), { type: "mcp.authenticate", server: row.name }),
    reconnect: (row: McpStatusRow) => run(serverKey(row.name), { type: "mcp.reconnect", server: row.name }),
    enabled: (row: McpStatusRow, action: McpEnabledAction) => run(serverKey(row.name), { type: "mcp.setEnabled", server: row.name, scope: action.scope, enabled: action.enabled, expected: row.expected }),
    client: (row: McpStatusRow, action: McpClientAction) => run(serverKey(row.name), { type: "mcp.setClient", server: row.name, scope: row.definitionScope, client: action.client, expected: row.expected }),
    describe: (row: McpStatusRow) => run(serverKey(row.name), async () => {
      const answer = await client.prompt({ title: `${MCP_DESCRIPTION_FIELD.title}: ${row.name}`, detail: MCP_DESCRIPTION_FIELD.detail, initialValue: row.description ?? "", confirmLabel: "Save", validate: mcpDescriptionProblem }, signal)
      const description = answer?.trim()
      return description === undefined || description === (row.description ?? "") ? undefined : { type: "mcp.setDescription", server: row.name, description, expected: row.expected }
    }),
    remove: (row: McpStatusRow) => run(serverKey(row.name), async () => {
      const { title, message, confirmLabel } = mcpRemovalConfirmation(row, client.project())
      const confirmed = await client.confirm({ title, detail: message, confirmLabel, destructive: true, cancelByDefault: true }, signal)
      return confirmed ? { type: "mcp.remove", server: row.name, scope: row.definitionScope, expected: row.expected } : undefined
    }),
  }
}
