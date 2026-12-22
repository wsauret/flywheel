import { Redacted } from "effect"
import { listenForBrowserReturn } from "../../../../infra/platform/browser-login-return.js"
import { accountAuthDir, globalConfigFile } from "../../../../infra/platform/files/paths.js"
import { createRuntimeConfigOwner } from "../../../config/runtime-config-owner.js"
import { configSection } from "../../../config/schema/config-section.js"
import type { MachineSetupContribution, MachineSetupHost } from "../../../module-contract/cli-contribution.js"
import { mcpConfigSection, resolveMcpTemplate, type McpServerConfig } from "../config.js"
import { McpVariableUnsetError } from "../errors.js"
import { createMcpCredentialStore, credentialKey, type McpCredentialStore } from "../oauth/credentials.js"
import { splitSecretHeaders, type MachineServer } from "./mcp.js"

const MCP = '"$HOME/.local/bin/flywheel" mcp'

/** Sends each global server over the approved SSH connection. The machine
 *  owns the sign-in, including registration and token storage. A failed
 *  server does not block another. Refusal of an SSH question stops setup. */
export const sendMcpServers: MachineSetupContribution = async ({ userDataRoot }, host) => {
  const owner = await createRuntimeConfigOwner({ configPath: globalConfigFile(userDataRoot), userDataRoot, watch: false })
  const { config, status } = owner.snapshot()
  await owner.dispose()
  if (status.kind === "malformed") {
    host.error("MCP servers: skipped. Check this computer's Flywheel settings.")
    return
  }
  const store = createMcpCredentialStore(accountAuthDir(userDataRoot))
  for (const [name, server] of Object.entries(configSection(config, mcpConfigSection).servers)) {
    let transfer: ReturnType<typeof toMachineServer>
    try {
      transfer = toMachineServer(name, server, store)
    } catch {
      host.error(`MCP ${name}: skipped. Check its settings, variables and saved credentials on this computer.`)
      continue
    }
    let result: string | undefined
    const imported = await host.start(`${MCP} import /dev/stdin`, {
      output: (line) => { if (line.startsWith("flywheel-mcp ")) result = line },
      say: () => {},
    }, transfer.input)
    try {
      if (await imported.exited !== 0 || result === undefined) {
        host.error(`MCP ${name}: the machine could not import the settings. Run \`flywheel mcp status\` there.`)
        continue
      }
    } finally {
      await imported.end()
    }
    if (result === "flywheel-mcp login") await signIn(name, host)
    else if (result === "flywheel-mcp failed") host.error(`MCP ${name}: could not connect. Run \`flywheel mcp status\` on the machine.`)
    else {
      const missing = transfer.omitted.length && result !== "flywheel-mcp kept" ? ` Set ${transfer.omitted.join(", ")} on the machine.` : ""
      host.print(`MCP ${name}: ${result === "flywheel-mcp copied" ? "copied" : "kept the machine's settings"}.${missing}`)
    }
  }
}

/** The only serialization of the sender's credential. A template stays a
 *  template. A missing variable cannot identify any stored header. */
function toMachineServer(name: string, server: McpServerConfig, store: McpCredentialStore) {
  const omitted: string[] = []
  if (server.url === undefined) {
    // The whole environment is sensitive. A variable reference carries no
    // literal value, unlike a reference with a default.
    const env = Object.fromEntries(Object.entries(server.env).filter(([key, value]) => {
      if (/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(value)) return true
      omitted.push(key)
      return false
    }))
    return { input: encode({ name, server: { ...server, env } }), omitted }
  }
  const { safe, secret } = splitSecretHeaders(name, server.headers)
  let url: string | undefined
  try {
    url = Redacted.value(resolveMcpTemplate(server.url, process.env))
  } catch (cause) {
    if (!(cause instanceof McpVariableUnsetError) || Object.keys(secret).length) throw cause
  }
  if (url) {
    for (const [key, value] of Object.entries(store.get(name, url)?.headers ?? {})) secret[key] = Redacted.value(value)
  }
  const stored = url && Object.keys(secret).length ? { key: credentialKey(name, url), headers: secret } : undefined
  return { input: encode({ name, server: { ...server, headers: safe }, ...(stored ? { stored } : {}) }), omitted }
}

function encode(flywheelServer: MachineServer) {
  return Redacted.make(new TextEncoder().encode(JSON.stringify({ flywheelServer })))
}

/** Never display the SSH streams. Both the server and its sign-in page can
 *  put sensitive text in them. A failed or interrupted login closes the
 *  listener even if the browser never comes back. */
async function signIn(name: string, host: MachineSetupHost): Promise<void> {
  const page = Promise.withResolvers<string>()
  let readingPage = false
  const login = await host.start(`${MCP} login ${host.shellQuoted(name)}`, {
    output(line) {
      if (readingPage) page.resolve(line.trim())
      readingPage = line === `Open this URL to authenticate ${name}:`
    },
    say: () => {},
  })
  const listening = new AbortController()
  const skipped = Promise.withResolvers<"skipped" | "timed out">()
  const timer = host.prompt ? undefined : setTimeout(() => skipped.resolve("timed out"), 10 * 60_000)
  const later = `To sign in later, run \`flywheel mcp login ${/^[\w.-]+$/.test(name) ? name : host.shellQuoted(name)}\` on the machine.`
  try {
    const done = Promise.race([login.exited, skipped.promise])
    const first = await Promise.race([page.promise, done.then(() => undefined)])
    if (first !== undefined) {
      const listener = await listenForBrowserReturn(first, listening.signal)
      if (!listener) {
        host.error(`MCP ${name}: this computer could not receive the browser's return. ${later} If you use this computer's browser then, open the final address from its address bar on the machine.`)
        return
      }
      const opened = await Promise.race([host.openUrl(first).catch(() => false), done])
      if (opened === false) host.print(`MCP ${name}: open this sign-in page in a browser on this computer: ${first}`)
      void host.prompt?.(`Sign in to ${name} in the browser (Enter: skip) `, { signal: listening.signal }).then(
        () => skipped.resolve("skipped"),
        (cause: unknown) => { if (!listening.signal.aborted) skipped.reject(cause) },
      )
      const address = await Promise.race([listener.address, done])
      listening.abort()
      if (Redacted.isRedacted(address) && !await deliverReturn(first, address, host, skipped.promise)) {
        host.error(`MCP ${name}: could not deliver the browser's return. ${later}`)
        return
      }
    }
    const status = await done
    if (status === 0) host.print(`MCP ${name}: signed in.`)
    else host.error(`MCP ${name}: sign-in ${typeof status === "string" ? status : "failed"}. ${later}`)
  } finally {
    clearTimeout(timer)
    listening.abort()
    await login.end()
  }
}

/** Use only the loopback destination the listener accepted, never a Host
 *  header supplied by a caller. Feed curl its URL as data, not an argument. */
async function deliverReturn(page: string, address: Redacted.Redacted<string>, host: MachineSetupHost, stopped: Promise<string>): Promise<boolean> {
  const redirect = new URL(new URL(page).searchParams.get("redirect_uri") ?? "")
  redirect.search = new URL(Redacted.value(address)).search
  const input = Redacted.make(new TextEncoder().encode(`url = ${JSON.stringify(redirect.href)}\n`))
  // The callback answers an OAuth denial with HTTP 400. It reached the
  // listener, so only the login process can say whether the grant succeeded.
  const delivery = await host.start("curl -q -sS --noproxy '*' --globoff --config -", { output: () => {}, say: () => {} }, input)
  try {
    return await Promise.race([delivery.exited, stopped]) === 0
  } finally {
    await delivery.end()
  }
}
