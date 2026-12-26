/** A local stand-in for the ChatGPT backend, for the scenes that spend nothing.
 *
 *  The installed client runs unchanged: a proxy sends its requests for the
 *  backend to this process and refuses every other host, so that no request of
 *  a staged account leaves the machine. */
import { createServer, connect, type Server } from "node:net"
import { join } from "node:path"
import { Schema } from "effect"

const HOST = "chatgpt.com"

/** One answer of the model: what it says, the tool it calls, or a turn that stays at work. */
export interface Turn {
  readonly say?: string
  /** A freeform tool takes its input as plain text. */
  readonly call?: { readonly name: string; readonly input: string | { readonly [field: string]: unknown } }
  /** The answer never ends, so the chat keeps working while the screen is captured. */
  readonly working?: true
}

/** The answers to one message of the person, in order. A tool result asks for the next one. */
export interface Exchange {
  readonly message: string
  readonly title: string
  /** The title of a narrow place, which a client cuts after 14 characters. Absent repeats the title. */
  readonly short?: string
  readonly turns: readonly Turn[]
}

export interface AccountUsage {
  readonly account: string
  readonly fiveHours: number
  readonly week: number
}

export interface ScriptedModel {
  readonly id: string
  readonly name: string
}

export interface ScriptedProvider {
  /** Sends the client's provider requests here. */
  readonly environment: { readonly [name: string]: string }
  stop(): void
}

const inputItem = Schema.StructWithRest(
  Schema.Struct({ type: Schema.optionalKey(Schema.String), role: Schema.optionalKey(Schema.String), content: Schema.optionalKey(Schema.Unknown) }),
  [Schema.Record(Schema.String, Schema.Unknown)],
)
const decodeRequest = Schema.decodeUnknownSync(Schema.StructWithRest(
  Schema.Struct({ model: Schema.String, instructions: Schema.optionalKey(Schema.String), input: Schema.Array(inputItem) }),
  [Schema.Record(Schema.String, Schema.Unknown)],
))
type ModelRequest = ReturnType<typeof decodeRequest>

function answer(request: ModelRequest, script: readonly Exchange[]): Turn {
  const everything = JSON.stringify(request.input)
  if (request.instructions?.includes("Write a title for a work session") || everything.includes("Write a title for a work session")) {
    const { title, short = title } = script.find(({ message }) => everything.includes(message)) ?? { title: "New session" }
    return { say: `TITLE: ${title}\nSHORT: ${short}` }
  }
  let results = 0
  for (const item of request.input.toReversed()) {
    if (item.type === "function_call_output" || item.type === "custom_tool_call_output") results++
    if (item.role !== "user") continue
    const exchange = script.find(({ message }) => JSON.stringify(item.content).includes(message))
    if (exchange !== undefined) return exchange.turns[Math.min(results, exchange.turns.length - 1)] ?? {}
  }
  return { say: "Ready." }
}

function callItem(id: string, { name, input }: NonNullable<Turn["call"]>) {
  const call = { id: `call_${id}`, call_id: `call_${id}`, name, status: "completed" }
  return typeof input === "string"
    ? { ...call, type: "custom_tool_call", input }
    : { ...call, type: "function_call", arguments: JSON.stringify(input) }
}

function stream(model: string, turn: Turn): Response {
  const id = crypto.randomUUID().replaceAll("-", "")
  const items = [
    ...(turn.say === undefined ? [] : [{ type: "message", id: `msg_${id}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: turn.say, annotations: [] }] }]),
    ...(turn.call === undefined ? [] : [callItem(id, turn.call)]),
  ]
  const events = [
    { type: "response.created", response: { id: `resp_${id}`, model, status: "in_progress", output: [] } },
    ...items.flatMap((item, output_index) => [
      { type: "response.output_item.added", output_index, item },
      ...(item.type === "message" ? [{ type: "response.output_text.delta", output_index, item_id: item.id, content_index: 0, delta: turn.say }] : []),
      { type: "response.output_item.done", output_index, item },
    ]),
    ...(turn.working ? [] : [{
      type: "response.completed",
      response: { id: `resp_${id}`, model, status: "completed", output: items, usage: { input_tokens: 9200, input_tokens_details: { cached_tokens: 8100 }, output_tokens: 180, output_tokens_details: { reasoning_tokens: 40 }, total_tokens: 9380 } },
    }]),
  ]
  const text = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text))
      if (!turn.working) controller.close()
    },
  })
  return new Response(body, { headers: { "content-type": "text/event-stream" } })
}

function usageReport({ fiveHours, week }: AccountUsage, now: number) {
  const window = (used_percent: number, hours: number, resetsInHours: number) => ({
    used_percent, limit_window_seconds: hours * 3600, reset_after_seconds: resetsInHours * 3600, reset_at: Math.floor(now / 1000) + Math.round(resetsInHours * 3600),
  })
  return { plan_type: "pro", rate_limit: { primary_window: window(fiveHours, 5, 2.4), secondary_window: window(week, 168, 74) } }
}

async function certificate(directory: string): Promise<{ key: string; cert: string }> {
  const key = join(directory, "provider.key")
  const cert = join(directory, "provider.pem")
  const made = Bun.spawn([
    "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-keyout", key, "-out", cert,
    "-subj", `/CN=${HOST}`, "-addext", `subjectAltName=DNS:${HOST}`,
  ], { stdout: "ignore", stderr: "pipe", windowsHide: true })
  const complaint = await new Response(made.stderr).text()
  if (await made.exited !== 0) throw new Error(`openssl could not make the certificate of the scripted provider: ${complaint}`)
  return { key, cert }
}

/** Tunnels the client's connections to `HOST` into the local server, and no other connection anywhere. */
function startProxy(targetPort: number): Promise<Server> {
  const proxy = createServer((client) => {
    client.on("error", () => client.destroy())
    client.once("data", (head) => {
      if (!head.toString("latin1").startsWith(`CONNECT ${HOST}:443 `)) {
        client.end("HTTP/1.1 502 Host is not staged\r\n\r\n")
        return
      }
      const server = connect(targetPort, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection established\r\n\r\n")
        client.pipe(server).pipe(client)
      })
      server.on("error", () => client.destroy())
    })
  })
  return new Promise((resolve, reject) => {
    proxy.once("error", reject).listen(0, "127.0.0.1", () => resolve(proxy))
  })
}

export async function startScriptedProvider(options: {
  directory: string
  models: readonly ScriptedModel[]
  accounts: readonly AccountUsage[]
  script: readonly Exchange[]
}): Promise<ScriptedProvider> {
  const { key, cert } = await certificate(options.directory)
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 0, tls: { key: Bun.file(key), cert: Bun.file(cert) },
    async fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname.endsWith("/models")) {
        return Response.json({ models: options.models.map(({ id, name }) => ({
          slug: id, display_name: name, context_window: 400_000, max_context_window: 400_000, input_modalities: ["text", "image"],
          supported_reasoning_levels: ["low", "medium", "high", "xhigh"].map((effort) => ({ effort })),
        })) })
      }
      if (pathname.endsWith("/wham/usage")) {
        const usage = options.accounts.find(({ account }) => account === request.headers.get("chatgpt-account-id"))
        if (usage !== undefined) return Response.json(usageReport(usage, Date.now()))
      }
      if (request.method === "POST" && pathname.endsWith("/responses")) {
        const bytes = await request.bytes()
        const body = decodeRequest(JSON.parse(new TextDecoder().decode(request.headers.get("content-encoding") === "zstd" ? Bun.zstdDecompressSync(bytes) : bytes)))
        return stream(body.model, answer(body, options.script))
      }
      // Also the answer to the client's WebSocket handshake, after which it streams over HTTP.
      return Response.json({ detail: "Not staged" }, { status: 404 })
    },
  })
  const proxy = await startProxy(server.port ?? 0)
  const address = proxy.address()
  if (address === null || typeof address === "string") throw new Error("the proxy of the scripted provider has no port")
  const url = `http://127.0.0.1:${address.port}`
  return {
    environment: { HTTPS_PROXY: url, https_proxy: url, HTTP_PROXY: url, http_proxy: url, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost", NODE_EXTRA_CA_CERTS: cert, SSL_CERT_FILE: cert },
    stop() {
      proxy.close()
      void server.stop(true)
    },
  }
}
