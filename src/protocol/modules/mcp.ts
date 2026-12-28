import { Schema } from "effect"
import { defineProtocolDomain, defineProtocolModule, defineProtocolMutation, type ModuleRow } from "../protocol-module.js"
import type { RuntimeCursorIdentity, RuntimePosition } from "../runtime/runtime-ui-protocol-types.js"

/** The workspace-scoped effective MCP registry and its lossless management
 * actions. Credentials belong to the account, not a provider auth profile. */

/** One configured server's connection lifecycle as a client may see it. The
 *  manager's internal entry union carries connection handles beside each tag;
 *  only the tag crosses the wire, and the manager's row builder is the
 *  compile-time check that its states and these stay the same set. */
type McpServerStatus = "pending" | "ready" | "failed" | "needs_auth" | "disabled"

/** Stable identifier for a failure the client may want to present with its
 *  own wording; `error` stays the human-readable fallback. */
type McpStatusErrorCode = "connection_failed" | "tools_unreadable" | "login_unreachable"

export interface McpConnectionStatusRow {
  readonly name: string
  readonly status: McpServerStatus
  readonly toolCount: number
  readonly error?: string
  readonly errorCode?: McpStatusErrorCode
}

type McpScope = "global" | "project"

/** The MCP client that connects to an HTTP server, and why. Flywheel connects by default. Claude connects when
 *  a person chose it, or when Flywheel's built-in list names the server, with the list's one-line reason. */
export type McpClientChoice =
  | { readonly kind: "flywheel" }
  | { readonly kind: "claude"; readonly source: "chosen" }
  | { readonly kind: "claude"; readonly source: "built-in"; readonly service: string; readonly reason: string }

/** Where a server comes from when no Flywheel configuration defines it: a connector that the person added on
 *  claude.ai, served by the Claude login `login` (the login's identity as the person reads it). */
interface McpConnectorSource {
  readonly kind: "claude.ai"
  readonly login: string
}

/** Applied connection status and private, opaque management expectations.
 * No connection configuration or canonical project path crosses this boundary. */
export interface McpStatusRow extends McpConnectionStatusRow {
  readonly definitionScope: McpScope
  readonly enabledScope: McpScope
  readonly enabled: boolean
  readonly hasGlobalFallback: boolean
  readonly expected: string
  /** Present for an HTTP server only: a stdio server has no client choice. */
  readonly client?: McpClientChoice
  /** Present for a claude.ai connector only. */
  readonly source?: McpConnectorSource
  /** The person's own description of the server, absent when they wrote none. */
  readonly description?: string
}

/** What every client reads of MCP: the server rows and whether the person turned claude.ai connectors on. */
export interface McpStatusView {
  readonly servers: readonly McpStatusRow[]
  readonly claudeAiConnectors: boolean
}

interface RuntimeMcpStatusSnapshotResult extends McpStatusView {
  readonly snapshotPosition: RuntimePosition
}

type McpPatchPayload = McpStatusView & { readonly kind: "mcp.changed" }

const McpStatusRowSchema: Schema.Codec<McpStatusRow> = Schema.Struct({
  name: Schema.String,
  status: Schema.Literals(["pending", "ready", "failed", "needs_auth", "disabled"]),
  toolCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  error: Schema.optionalKey(Schema.String),
  errorCode: Schema.optionalKey(Schema.Literals(["connection_failed", "tools_unreadable", "login_unreachable"])),
  definitionScope: Schema.Literals(["global", "project"]),
  enabledScope: Schema.Literals(["global", "project"]),
  enabled: Schema.Boolean,
  hasGlobalFallback: Schema.Boolean,
  expected: Schema.String,
  client: Schema.optionalKey(Schema.Union([
    Schema.Struct({ kind: Schema.Literal("flywheel") }),
    Schema.Struct({ kind: Schema.Literal("claude"), source: Schema.Literal("chosen") }),
    Schema.Struct({ kind: Schema.Literal("claude"), source: Schema.Literal("built-in"), service: Schema.String, reason: Schema.String }),
  ])),
  source: Schema.optionalKey(Schema.Struct({ kind: Schema.Literal("claude.ai"), login: Schema.String })),
  description: Schema.optionalKey(Schema.String),
})
const RuntimeMcpStatusSnapshotResultSchema: Schema.Codec<RuntimeMcpStatusSnapshotResult> = Schema.Struct({ snapshotPosition: Schema.Number, servers: Schema.Array(McpStatusRowSchema), claudeAiConnectors: Schema.Boolean })
const McpPatchPayloadSchema: Schema.Codec<McpPatchPayload> = Schema.Struct({ kind: Schema.Literal("mcp.changed"), servers: Schema.Array(McpStatusRowSchema), claudeAiConnectors: Schema.Boolean })

/** The module's one domain, exported so its client homes read the view by
 *  this declaration and never by a domain literal. */
export const mcpDomain = defineProtocolDomain({
  domain: "mcp",
  scope: "workspace",
  // One patch carries every server row, so the newest supersedes any it overtook.
  delivery: "latest-collapsible",
  content: "whole-value",
  snapshot: { query: "mcpStatusSnapshot", result: RuntimeMcpStatusSnapshotResultSchema, deadline: "control" },
  patch: McpPatchPayloadSchema,
  view: {
    snapshot: (result): McpStatusView => ({ servers: result.servers, claudeAiConnectors: result.claudeAiConnectors }),
    patch: (payload): McpStatusView => ({ servers: payload.servers, claudeAiConnectors: payload.claudeAiConnectors }),
  },
})

export const mcpCursor = (): RuntimeCursorIdentity => ({ scope: "workspace", domain: mcpDomain.domain })

const McpRepairResultSchema = Schema.Union([Schema.Struct({ ok: Schema.Literal(true) }), Schema.Struct({ ok: Schema.Literal(false), error: Schema.String })])

/** Reauthenticate one server: a user action that drives a browser handoff, so it is lossless (ARCH-PROTOCOL-020). */
const mcpAuthenticate = defineProtocolMutation({
  type: "mcp.authenticate",
  fields: { server: Schema.String },
  result: McpRepairResultSchema,
})

/** Start a new connection attempt for one failed server. Configuration and
 *  every other server stay as they are. */
const mcpReconnect = defineProtocolMutation({
  type: "mcp.reconnect",
  fields: { server: Schema.String },
  result: McpRepairResultSchema,
})

/** A committed save can report publication or connection-application degradation. */
export type McpManagementResult = { readonly ok: true; readonly warning?: string } | { readonly ok: false; readonly error: string }

const McpManagementResultSchema: Schema.Codec<McpManagementResult> = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), warning: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ ok: Schema.Literal(false), error: Schema.String }),
])
const selectedFields = { server: Schema.String, scope: Schema.Literals(["global", "project"]), expected: Schema.String }
const mcpSetEnabled = defineProtocolMutation({
  type: "mcp.setEnabled",
  fields: { ...selectedFields, enabled: Schema.Boolean },
  result: McpManagementResultSchema,
})
/** Choose the MCP client of one HTTP server in the scope that defines it. */
const mcpSetClient = defineProtocolMutation({
  type: "mcp.setClient",
  fields: { ...selectedFields, client: Schema.Literals(["flywheel", "claude"]) },
  result: McpManagementResultSchema,
})
/** Change the text that describes one server in this project: the project's own when it has one, else the text for all
 *  projects. An empty description removes it. */
const mcpSetDescription = defineProtocolMutation({
  type: "mcp.setDescription",
  fields: { server: Schema.String, expected: Schema.String, description: Schema.String },
  result: McpManagementResultSchema,
})
/** Turn the account's claude.ai connectors on or off for every project. */
const mcpSetClaudeAiConnectors = defineProtocolMutation({
  type: "mcp.setClaudeAiConnectors",
  fields: { enabled: Schema.Boolean },
  result: McpManagementResultSchema,
})
const mcpRemove = defineProtocolMutation({
  type: "mcp.remove",
  fields: selectedFields,
  result: McpManagementResultSchema,
})

export interface McpEnabledAction {
  readonly scope: McpScope
  readonly enabled: boolean
  readonly label: string
}

/** Plain enabled action edits the authored override when one exists. The label names the `project` that the change
 *  applies to (PI-INTERACTION-199). */
export function mcpEnabledAction(row: McpStatusRow, project: string): McpEnabledAction {
  return { scope: row.enabledScope, enabled: !row.enabled, label: `${row.enabled ? "Turn off" : "Turn on"} in ${row.enabledScope === "global" ? "all projects" : project}` }
}

/** Unoverridden globals also offer a private project choice. */
export function mcpProjectEnabledAction(row: McpStatusRow, project: string): McpEnabledAction | undefined {
  if (row.definitionScope !== "global" || row.enabledScope !== "global") return undefined
  return { scope: "project", enabled: !row.enabled, label: `${row.enabled ? "Turn off" : "Turn on"} in ${project}` }
}

/** Show only project choices and connector identities, not the default scope. */
export function mcpScopeDetail(row: McpStatusRow, project = "this project"): string {
  const scope = row.definitionScope === "project" ? `Only in ${project}`
    : row.enabledScope === "project" ? row.enabled ? `Turned on in ${project}` : `Turned off in ${project} only` : ""
  return [row.source?.login, scope].filter(Boolean).join(" · ")
}

/** A project override already says "Turned off" in the scope line. */
export function mcpStateLine(row: McpConnectionStatusRow & Partial<Pick<McpStatusRow, "definitionScope" | "enabledScope">>): string {
  switch (row.status) {
    case "failed": return row.error || "Connection failed"
    case "needs_auth": return "Sign-in needed"
    case "disabled": return row.definitionScope === "global" && row.enabledScope === "project" ? "" : "Turned off"
    case "pending": return "Connecting"
    case "ready": return `${row.toolCount} tool${row.toolCount === 1 ? "" : "s"}`
  }
}

/** The switch that offers the person's claude.ai connectors as MCP servers, as every client and the config describe it. */
export const MCP_CLAUDE_AI_CONNECTORS = {
  label: "Use claude.ai connectors",
  description: "Adds the connectors of your Claude logins, not of setup tokens. The model that uses one gets its data.",
} as const

/** The row detail of a server that connects through Claude or comes from claude.ai, or nothing for one that Flywheel
 *  connects. */
export function mcpClientDetail(row: Pick<McpStatusRow, "client" | "source">): string | undefined {
  if (row.source !== undefined) return "From claude.ai"
  return row.client?.kind === "claude" ? "Connects through Claude" : undefined
}

/** Why a server connects through Claude, or where a claude.ai connector is managed, or nothing for a server that
 *  Flywheel connects. */
export function mcpClientReason(row: Pick<McpStatusRow, "client"> & Partial<Pick<McpStatusRow, "source" | "status">>): string | undefined {
  if (row.source !== undefined) return row.status === "needs_auth" ? "Sign in to this connector at claude.ai." : "Manage it at claude.ai."
  const client = row.client
  if (client?.kind !== "claude") return undefined
  return client.source === "chosen" ? "You chose Claude as this server's client."
    : `${client.reason}, so Flywheel connects through Claude. ${client.service}'s sign-in page will name Claude, not Flywheel.`
}

export interface McpRepairAction {
  readonly kind: "authenticate" | "reconnect"
  readonly label: string
}

/** The action that repairs a row's connection, or nothing for a row that needs none. A failed server reconnects, and
 *  so does a claude.ai connector that needs a sign-in, once the person signed in to it at claude.ai. */
export function mcpRepairAction(row: Pick<McpStatusRow, "status" | "client" | "source">): McpRepairAction | undefined {
  if (row.status === "failed" || (row.status === "needs_auth" && row.source !== undefined)) return { kind: "reconnect", label: "Reconnect" }
  if (row.status !== "needs_auth") return undefined
  return { kind: "authenticate", label: row.client?.kind === "claude" ? "Sign in with Claude" : "Authenticate" }
}

/** The most characters of a server's description that agents read. */
export const MCP_DESCRIPTION_LIMIT = 160

/** The field that describes a server to agents, as every client labels it. */
export const MCP_DESCRIPTION_FIELD = {
  title: "Server description",
  detail: "One line that agents read when they choose tools. Leave it empty to use the server's own description.",
} as const

/** What a client says about a description that does not fit, or nothing for one that does. */
export function mcpDescriptionProblem(description: string): string | undefined {
  const { length } = [...description.trim()]
  return length > MCP_DESCRIPTION_LIMIT ? `Use at most ${MCP_DESCRIPTION_LIMIT} characters; this text has ${length}.` : undefined
}

/** The label of the row action that edits the person's description, or nothing for a claude.ai connector, which no
 *  Flywheel configuration defines. */
export function mcpDescriptionLabel(row: Pick<McpStatusRow, "source" | "description">): string | undefined {
  if (row.source !== undefined) return undefined
  return row.description === undefined ? "Add description" : "Edit description"
}

/** Whether a client offers Remove: a claude.ai connector is removed on claude.ai, not in Flywheel. */
export function mcpRemovable(row: Pick<McpStatusRow, "source">): boolean {
  return row.source === undefined
}

export interface McpClientAction {
  readonly client: "flywheel" | "claude"
  readonly label: string
}

/** The row action that switches the client of an HTTP server, or nothing for a stdio server. */
export function mcpClientAction(row: Pick<McpStatusRow, "client">): McpClientAction | undefined {
  if (row.client === undefined) return undefined
  return row.client.kind === "claude" ? { client: "flywheel", label: "Use Flywheel as client" } : { client: "claude", label: "Use Claude as client" }
}

/** Added to a failed Flywheel sign-in when the server has no client registration endpoint or refused registration. */
export const MCP_REGISTRATION_HINT = "This server may accept only approved apps. You can try Use Claude as client."

/** Removal always targets the defining scope, never an enabled-only override. */
export function mcpRemovalConfirmation(row: Pick<McpStatusRow, "name" | "definitionScope" | "hasGlobalFallback">, project: string): McpRemovalReview {
  return {
    title: "Remove server",
    message: row.definitionScope === "global"
      ? `Remove "${row.name}" from all projects? A project with its own "${row.name}" server keeps it. Your sign-in is kept.`
      : `Remove "${row.name}" from ${project}?${row.hasGlobalFallback ? " The server for all projects takes its place." : ""} Your sign-in is kept.`,
    confirmLabel: "Remove",
  }
}

export interface McpRemovalReview {
  readonly title: string
  readonly message: string
  readonly confirmLabel: string
}

/** The surface both client homes register the server list under. */
export const MCP_SURFACE = "mcp"

/** The command that opens the surface; the intro row points a person at it. */
export const MCP_COMMAND = "mcp"
/** The command's one name, which its surface also heads with. */
export const MCP_COMMAND_NAME = "MCP servers"

const OPEN: ModuleRow["action"] = { kind: "surface", id: MCP_SURFACE }

/** Servers a person has to act on: a lapsed token or a failed connection. */
function mcpServersNeedingAttention(servers: readonly McpStatusRow[]): readonly McpStatusRow[] {
  return servers.filter((row) => row.status === "needs_auth" || row.status === "failed")
}

export const mcpProtocol = defineProtocolModule({
  id: "mcp",
  domains: [mcpDomain],
  mutations: [mcpAuthenticate, mcpReconnect, mcpSetEnabled, mcpSetClient, mcpSetDescription, mcpSetClaudeAiConnectors, mcpRemove],
  rows: {
    // Healthy servers render nothing on the intro card; the row exists only to alert.
    intro: (read) => {
      const attention = mcpServersNeedingAttention(read(mcpDomain)?.servers ?? []).length
      return attention === 0 ? [] : [{ id: "mcp", label: "mcp", value: `${attention} need${attention === 1 ? "s" : ""} attention`, hint: "to fix", tone: "warning", action: { kind: "command", id: MCP_COMMAND } }]
    },
    status: (read) => {
      const servers = read(mcpDomain)?.servers
      if (servers === undefined) return []
      if (servers.length === 0) return [{ id: "mcp", label: "MCP servers", value: "none configured", action: OPEN }]
      const attention = mcpServersNeedingAttention(servers).length
      if (attention > 0) return [{ id: "mcp", label: "MCP servers", value: `${attention} of ${servers.length} need${attention === 1 ? "s" : ""} attention`, tone: "warning", action: OPEN }]
      const tools = servers.reduce((total, server) => total + server.toolCount, 0)
      return [{ id: "mcp", label: "MCP servers", value: `${servers.length} configured, ${tools} tool${tools === 1 ? "" : "s"}`, action: OPEN }]
    },
  },
})
