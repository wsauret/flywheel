import { mcpDescriptionProblem } from "../../../../protocol/modules/mcp.js"
import { BUILT_IN_CLAUDE_SERVER_NAMES } from "../clients.js"

interface McpAddSpec {
  readonly name: string
  readonly server:
    | { readonly url: string; readonly headers: StringDictionary; readonly oauth?: McpOAuthClientSpec; readonly client?: "flywheel" | "claude" }
    | { readonly command: string; readonly args: string[]; readonly env: StringDictionary }
  /** Ask for the OAuth client secret and keep it in the credential store. */
  readonly askClientSecret: boolean
}

interface McpOAuthClientSpec {
  readonly client_id?: string
  readonly callback_port?: number
}

interface StringDictionary {
  [key: string]: string
}

export type McpCliAction = (
  | { readonly kind: "login"; readonly name: string; readonly askClientSecret: boolean }
  | { readonly kind: "status" }
  | { readonly kind: "add"; readonly spec: McpAddSpec }
  | { readonly kind: "import"; readonly path: string }
  | { readonly kind: "remove"; readonly name: string }
  | { readonly kind: "enabled"; readonly name: string; readonly enabled: boolean }
  | { readonly kind: "client"; readonly name: string; readonly client: "flywheel" | "claude" }
  | { readonly kind: "describe"; readonly name: string; readonly description: string }
  | { readonly kind: "help" }
  | { readonly kind: "error"; readonly message: string }
) & { readonly local?: true }

export const MCP_USAGE = `Usage: flywheel mcp <command> [--local]

Commands:
  add <name> --url <url>              Add a remote (streamable HTTP) MCP server
  add <name> -- <command> [args...]   Add a local (stdio) MCP server
  login <name> [--client-secret]      Start a new OAuth sign-in for an HTTP MCP server
  status                              Show configured MCP server status
  list                                Alias for status
  enable <name>                       Turn on an MCP server
  disable <name>                      Turn off an MCP server
  client <name> claude|flywheel       Set the MCP client of an HTTP server
  describe <name> <text>              Describe a server in one line that agents read when they
                                      choose tools; "" removes the description
  import <path>                       Import servers from a .mcp.json or ~/.claude.json file
  remove <name>                       Remove a server after you confirm; keep saved credentials

Scope:
  --local                 Use the private choices of the current project. You can put
                          it anywhere before --. Without it, every command uses the
                          global configuration. With enable, disable or describe,
                          --local changes only this project, also for a global server.

Options for add:
  --header "Name: value"   Add an HTTP header (repeatable). Flywheel keeps the literal
                           value of a sensitive header, such as Authorization, in the
                           Flywheel credential store, not in flywheel.toml. A \${VAR}
                           value stays a template in flywheel.toml.
  --env KEY=VALUE          Set an environment variable for a stdio server (repeatable)
  --client-id <id>         Use a pre-registered OAuth client (for servers without dynamic registration)
  --client-secret          Ask for the OAuth client secret (or read MCP_CLIENT_SECRET); also on login.
                           Needs --client-id. Does not apply to a server that uses Claude as its client.
  --callback-port <port>   Fixed OAuth callback port (for a registered redirect URL)
  --client claude|flywheel The MCP client of an HTTP server. claude connects through the
                           Claude engine that ships with Flywheel, for a server that
                           accepts only approved apps; its sign-in page then names Claude.
                           Default: Flywheel, except for the servers on Flywheel's built-in
                           list. With claude, --client-id and --callback-port set
                           the OAuth settings of the Claude engine.

Variables:
  The url, header values, the command, args, and --env values can contain
  \${VAR} and \${VAR:-default}. Flywheel expands them each time it connects.
  \${VAR:-default} uses the default when VAR is not set or is empty. When a
  variable without a default is not set, status shows its name.

Import:
  import reads the mcpServers of a .mcp.json file. A ~/.claude.json file also has
  servers for each project. Without --local, the top-level servers become global
  and the servers of each project become private choices of that project. With
  --local, the top-level servers and the servers of the current project become
  private choices of the current project. A name that exists already is skipped.

Servers that use Claude:
  Some servers accept only approved apps. They accept the Claude engine that
  ships with Flywheel, but not Flywheel itself. Flywheel connects to such a server
  through Claude, so the server's sign-in page names Claude, not Flywheel.
  Flywheel still runs and records every tool call, and the engine connects from
  this computer straight to the server. You do not need a Claude account.
  Flywheel's built-in list names these servers: ${BUILT_IN_CLAUDE_SERVER_NAMES}.
  Every other server uses Flywheel unless you add it with --client claude. Change
  the client of a server with "flywheel mcp client", or with "Use Claude as
  client" or "Use Flywheel as client" in /mcp.

claude.ai connectors:
  Turn on "Use claude.ai connectors" in /mcp, or set claude_ai_connectors = true
  in the [mcp] section of the config, to add the connectors of the Claude logins
  of your auth profile as MCP servers. A setup token gives no connectors. Connector
  data goes to whichever model uses their tools. status lists them with their
  login; manage them at claude.ai.

Examples:
  flywheel mcp add linear --url https://mcp.linear.app/mcp
  flywheel mcp login linear
  flywheel mcp add linear -- npx -y mcp-remote https://mcp.linear.app/mcp
  flywheel mcp --local disable linear`

const HELP_OPTIONS = new Set(["--help", "-h"])

/** Parses the arguments after `flywheel mcp`. Options are read only before `--`, because the arguments after it
 *  belong to a stdio server's command. */
export function parseMcpArgs(args: readonly string[]): McpCliAction {
  const delimiter = args.indexOf("--")
  const optionEnd = delimiter < 0 ? args.length : delimiter
  const options = args.slice(0, optionEnd)
  if (args.length === 0 || args[0] === "help" || options.some((arg) => HELP_OPTIONS.has(arg))) return { kind: "help" }
  if (options.includes("--local")) {
    const parsed = parseCommand(args.filter((arg, index) => index >= optionEnd || arg !== "--local"))
    return parsed.kind === "error" ? parsed : { ...parsed, local: true }
  }
  return parseCommand(args)
}

function parseCommand(args: readonly string[]): McpCliAction {
  const [command, ...rest] = args
  if (command === undefined) return { kind: "error", message: "mcp needs a command" }
  if (command.startsWith("-")) return { kind: "error", message: `Unknown mcp option: ${command}` }
  if (command === "add") return parseAdd(rest)
  const operands = commandOperands(command, rest, command === "login" ? ["--client-secret"] : [])
  if ("message" in operands) return { kind: "error", message: operands.message }
  const { names, flags } = operands
  if (command === "status" || command === "list") return names.length === 0 ? { kind: "status" } : { kind: "error", message: `mcp ${command} takes no arguments, got: ${names[0]}` }
  if (command === "remove") return names.length === 1 && names[0] !== undefined ? { kind: "remove", name: names[0] } : { kind: "error", message: "mcp remove needs exactly one server name" }
  if (command === "login") return names.length === 1 && names[0] ? { kind: "login", name: names[0], askClientSecret: flags.length > 0 } : { kind: "error", message: "mcp login needs exactly one server name" }
  if (command === "import") return names.length === 1 && names[0] ? { kind: "import", path: names[0] } : { kind: "error", message: "mcp import needs exactly one path" }
  if (command === "enable" || command === "disable") return names.length === 1 && names[0] !== undefined ? { kind: "enabled", name: names[0], enabled: command === "enable" } : { kind: "error", message: `mcp ${command} needs exactly one server name` }
  if (command === "describe") {
    const [name, description] = names
    if (name === undefined || description === undefined || names.length !== 2) return { kind: "error", message: "mcp describe needs a server name and one quoted text" }
    const problem = mcpDescriptionProblem(description)
    return problem === undefined ? { kind: "describe", name, description } : { kind: "error", message: problem }
  }
  if (command === "client") {
    const [name, client] = names
    if (name === undefined || names.length !== 2) return { kind: "error", message: "mcp client needs a server name and claude or flywheel" }
    if (client !== "claude" && client !== "flywheel") return { kind: "error", message: `mcp client expects claude or flywheel, got: ${client}` }
    return { kind: "client", name, client }
  }
  return { kind: "error", message: `Unknown mcp command: ${command}` }
}

/** The operands of a command that takes only names and the flags `allowed`, or the error that names the first other
 *  option. */
function commandOperands(command: string, args: readonly string[], allowed: readonly string[]): { readonly names: readonly string[]; readonly flags: readonly string[] } | { readonly message: string } {
  const unknown = args.find((arg) => arg.startsWith("-") && !allowed.includes(arg))
  if (unknown !== undefined) return { message: unknown === "--scope" ? scopeRefusal(command) : `Unknown mcp ${command} option: ${unknown}` }
  return { names: args.filter((arg) => !arg.startsWith("-")), flags: args.filter((arg) => arg.startsWith("-")) }
}

function scopeRefusal(command: string, value?: string): string {
  return `mcp ${command} does not support --scope${value === undefined ? "" : ` ${value}`}. Use --local for the private choices of the current project; without it, the configuration is global.`
}

/** Whether `url` can be the URL of a streamable HTTP server: an http or https URL. A URL that starts with a template
 *  is known only when Flywheel connects, so it is accepted; other templates are checked in place of a host or path
 *  part. */
function isHttpUrl(url: string): boolean {
  if (url.startsWith("${")) return true
  try {
    return ["http:", "https:"].includes(new URL(url.replaceAll(/\$\{[^}]*\}/g, "x")).protocol)
  } catch {
    return false
  }
}

// Accepts both Flywheel's native shape and the common `mcp add` shape that MCP vendors
// publish, so a vendor's install command works with only the binary name swapped:
// flags may precede the name, --transport http and --scope user (the global configuration) are tolerated, and the
// URL may be positional after the name.
function parseAdd(args: readonly string[]): McpCliAction {
  const positionals: string[] = []
  let url: string | undefined
  const headers: StringDictionary = {}
  const env: StringDictionary = {}
  let stdio: string[] | undefined
  let clientId: string | undefined
  let callbackPort: number | undefined
  let askClientSecret = false
  let client: "flywheel" | "claude" | undefined
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === undefined) continue
    if (arg === "--") { stdio = args.slice(i + 1); break }
    if (!arg.startsWith("-")) {
      positionals.push(arg)
      continue
    }
    if (arg === "--client-secret") { askClientSecret = true; continue }
    const value = args[i + 1]
    if (arg === "--client") {
      if (value !== "claude" && value !== "flywheel") return { kind: "error", message: `--client expects claude or flywheel, got: ${value ?? "nothing"}` }
      i += 1
      client = value
      continue
    }
    if (arg === "--client-id" || arg === "--callback-port") {
      if (value === undefined) return { kind: "error", message: `${arg} requires a value` }
      i += 1
      if (arg === "--client-id") { clientId = value; continue }
      const port = Number(value)
      if (!Number.isInteger(port) || port < 1 || port > 65535) return { kind: "error", message: `--callback-port expects a port from 1 to 65535, got: ${value}` }
      callbackPort = port
      continue
    }
    if (arg === "--url" || arg === "--header" || arg === "--env" || arg === "--transport" || arg === "--scope") {
      if (value === undefined) return { kind: "error", message: `${arg} requires a value` }
      i += 1
      if (arg === "--scope") {
        if (value === "user") continue // Vendor compatibility: the user scope is Flywheel's global configuration.
        return { kind: "error", message: scopeRefusal("add", value) }
      }
      if (arg === "--transport") {
        if (value === "http") continue // Vendor compatibility; streamable HTTP is the only remote transport
        return { kind: "error", message: `Unsupported transport: ${value} (only streamable HTTP is supported)` }
      }
      if (arg === "--url") { url = value; continue }
      if (arg === "--env") {
        const eq = value.indexOf("=")
        if (eq <= 0) return { kind: "error", message: `--env expects KEY=VALUE, got: ${value}` }
        env[value.slice(0, eq)] = value.slice(eq + 1)
        continue
      }
      const colon = value.indexOf(":")
      if (colon <= 0) return { kind: "error", message: `--header expects "Name: value", got: ${value}` }
      headers[value.slice(0, colon).trim()] = value.slice(colon + 1).trim()
      continue
    }
    return { kind: "error", message: `Unknown mcp add option: ${arg}` }
  }
  const [name, positionalUrl, ...extra] = positionals
  if (name === undefined) return { kind: "error", message: "mcp add requires a server name: flywheel mcp add <name> ..." }
  if (name.length === 0) return { kind: "error", message: "The MCP server name must not be empty" }
  if (extra.length > 0) return { kind: "error", message: `Unexpected argument: ${extra[0]}` }
  if (positionalUrl !== undefined) {
    if (url !== undefined) return { kind: "error", message: "URL given twice (positional and --url)" }
    url = positionalUrl
  }
  if (url !== undefined && stdio !== undefined) return { kind: "error", message: "mcp add takes either a URL or -- <command>, not both" }
  if (askClientSecret && clientId === undefined) return { kind: "error", message: "--client-secret requires --client-id" }
  if (url !== undefined) {
    if (!isHttpUrl(url)) return { kind: "error", message: `--url expects an http or https URL, got: ${url}` }
    if (Object.keys(env).length > 0) return { kind: "error", message: "--env only applies to stdio servers; use --header for remote servers" }
    const oauth: McpOAuthClientSpec = {
      ...(clientId === undefined ? {} : { client_id: clientId }),
      ...(callbackPort === undefined ? {} : { callback_port: callbackPort }),
    }
    if (askClientSecret && client === "claude") return { kind: "error", message: "--client-secret does not apply to a server that uses Claude as its client" }
    return { kind: "add", spec: { name, server: { url, headers, ...(Object.keys(oauth).length === 0 ? {} : { oauth }), ...(client === undefined ? {} : { client }) }, askClientSecret } }
  }
  if (clientId !== undefined || callbackPort !== undefined || client !== undefined) return { kind: "error", message: "--client, --client-id, and --callback-port only apply to remote servers" }
  const [stdioCommand, ...stdioArgs] = stdio ?? []
  if (stdioCommand === undefined) return { kind: "error", message: "mcp add requires a URL or -- <command> [args...]" }
  if (Object.keys(headers).length > 0) return { kind: "error", message: "--header only applies to remote servers; use --env for stdio servers" }
  return { kind: "add", spec: { name, server: { command: stdioCommand, args: stdioArgs, env }, askClientSecret } }
}
