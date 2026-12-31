import { renameSync, writeFileSync } from "node:fs"
import { once } from "node:events"
import { createConnection, createServer, type Server, type Socket } from "node:net"
import { dirname, join } from "node:path"
import { Schema } from "effect"

import { accountServeSocketPath } from "../../src/infra/platform/files/paths.js"
import { encodeAccountAttachResponse } from "../../src/protocol/runtime/account-attach.js"
import { AnswerGate, FAILED_ANSWER, gateRpcLane, type RpcLane } from "./answer-gate.js"

const LOOPBACK = "127.0.0.1"
const LINE_FEED = 10
const READY = encodeAccountAttachResponse({ kind: "ready" })

const answerCommandSchema = Schema.Struct({
  order: Schema.optionalKey(Schema.Struct({ name: Schema.NonEmptyString, hold: Schema.Boolean, fail: Schema.Boolean })),
  release: Schema.optionalKey(Schema.Boolean),
})
export type AnswerCommand = typeof answerCommandSchema.Type

const decodeAttach = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ intent: Schema.String, module: Schema.optionalKey(Schema.String) })))

/** Hands each whole line to `onLine` until that returns the consumer of all later bytes. */
function linesUntil(onLine: (line: Buffer) => ((rest: Buffer) => void) | undefined): (chunk: Buffer) => void {
  let buffered = Buffer.alloc(0)
  let after: ((rest: Buffer) => void) | undefined
  return (chunk) => {
    if (after) return after(chunk)
    buffered = Buffer.concat([buffered, chunk])
    for (let end = buffered.indexOf(LINE_FEED); end >= 0; end = buffered.indexOf(LINE_FEED)) {
      const line = buffered.subarray(0, end + 1)
      buffered = buffered.subarray(end + 1)
      after = onLine(line)
      if (!after) continue
      if (buffered.length > 0) after(buffered)
      return
    }
  }
}

/** Ends both sockets when either one ends. */
function tie(first: Socket, second: Socket): void {
  for (const [socket, other] of [[first, second], [second, first]] as const) {
    socket.on("error", () => { other.destroy() })
    socket.on("close", () => { other.end() })
  }
}

/** One terminal connection: its attach line names the request, and a project's protocol follows the `ready` line. */
function gateTerminal(gate: AnswerGate, client: Socket, upstreamPath: string): void {
  const upstream = createConnection(upstreamPath)
  tie(client, upstream)
  client.on("data", linesUntil((line) => {
    const attach = decodeAttach(line.toString("utf8"))
    if (attach._tag === "None") {
      upstream.write(line)
      upstream.pipe(client)
      return (rest) => { upstream.write(rest) }
    }
    const { intent, module } = attach.value
    const fate = gate.take(intent === "runtime" ? "open" : module ?? intent)
    if (fate.fail) {
      void Promise.resolve(fate.released).then(() => { client.end(encodeAccountAttachResponse({ kind: "failed", error: FAILED_ANSWER })) })
      return () => {}
    }
    upstream.write(line)
    const lane: RpcLane | undefined = intent === "runtime" || intent === "look"
      ? gateRpcLane(gate, (bytes) => { client.write(bytes) }, (bytes) => { upstream.write(bytes) })
      : undefined
    const answer = lane === undefined ? (chunk: Buffer) => { client.write(chunk) } : linesUntil((reply) => {
      client.write(reply)
      return reply.toString("utf8") === READY ? lane.fromServer : undefined
    })
    if (fate.released === undefined) upstream.on("data", answer)
    else void fate.released.then(() => { upstream.on("data", answer) })
    return lane?.fromClient ?? ((rest) => { upstream.write(rest) })
  }))
}

interface BrowserLane {
  readonly upstream: WebSocket
  lane?: RpcLane
}

/** Serves what a browser asks of the sandbox's own loopback pages, at the address that the browser asked. */
function serveBrowser(gate: AnswerGate, command: (request: Request) => Promise<Response> | undefined) {
  return Bun.serve<BrowserLane>({
    hostname: LOOPBACK,
    port: 0,
    idleTimeout: 0,
    async fetch(request, server) {
      const commanded = command(request)
      if (commanded) return commanded
      const host = request.headers.get("Host") ?? ""
      if (!host.startsWith(`${LOOPBACK}:`)) return new Response("Only the sandbox's own pages are reachable here", { status: 403 })
      const { pathname, search } = new URL(request.url)
      if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
        const protocol = request.headers.get("Sec-WebSocket-Protocol") ?? ""
        const options: Bun.WebSocketOptions = { headers: { Origin: request.headers.get("Origin") ?? "" }, protocols: [protocol] }
        // Bun's constructor takes these options. The type of the DOM library, which wins here, knows only protocols.
        const upstream: WebSocket = Reflect.construct(WebSocket, [`ws://${host}${pathname}${search}`, options])
        upstream.binaryType = "arraybuffer"
        const opened = await new Promise<boolean>((resolve) => {
          upstream.addEventListener("open", () => { resolve(true) })
          upstream.addEventListener("close", () => { resolve(false) })
        })
        return opened && server.upgrade(request, { data: { upstream }, headers: { "Sec-WebSocket-Protocol": protocol } }) ? undefined : new Response("Refused", { status: 403 })
      }
      const fate = request.method === "POST" && !pathname.startsWith("/socket") ? gate.take(pathname.slice(pathname.lastIndexOf("/") + 1)) : undefined
      const response = fate?.fail ? new Response(FAILED_ANSWER, { status: 500 }) : await fetch(`http://${host}${pathname}${search}`, {
        method: request.method, headers: request.headers, body: request.body, redirect: "manual", signal: request.signal, decompress: false,
      })
      await fate?.released
      return response
    },
    websocket: {
      open(socket) {
        const { upstream } = socket.data
        const lane = gateRpcLane(gate, (bytes) => { socket.send(bytes) }, (bytes) => { upstream.send(new Uint8Array(bytes)) })
        socket.data.lane = lane
        upstream.addEventListener("message", (event: MessageEvent<ArrayBuffer>) => { lane.fromServer(new Uint8Array(event.data)) })
        upstream.addEventListener("close", (event) => { socket.close(event.code, event.reason) })
      },
      message(socket, message) { if (typeof message !== "string") socket.data.lane?.fromClient(message) },
      close(socket) { socket.data.upstream.close() },
    },
  })
}

async function listen(server: Server, address: string | { port: number; host: string }): Promise<void> {
  server.listen(address)
  await once(server, "listening")
}

/** The file that names the address of a sandbox's running answer gate. The
 *  address is the HTTP proxy for a browser, and takes the tester's commands. */
export const answersOriginFile = (root: string): string => join(root, "answers-origin")

/** Puts the gate between the sandbox's account service, which must run, and
 *  every client that connects after this. The service keeps its listening
 *  socket under another name, and the gate listens at the service's address.
 *  A service that starts later takes the address back, and its clients then
 *  pass no gate. Runs until its process ends. */
export async function serveAnswerGate(root: string, home: string): Promise<void> {
  const gate = new AnswerGate()
  const socketPath = accountServeSocketPath(join(home, ".flywheel"), "installed")
  // Of the same length, because a socket path has a limit of about 104 bytes.
  const upstreamPath = join(dirname(socketPath), "real.sock")
  renameSync(socketPath, upstreamPath)
  await listen(createServer((client) => { gateTerminal(gate, client, upstreamPath) }), socketPath)

  let origin = ""
  const browser = serveBrowser(gate, (request) => request.headers.get("Host") !== new URL(origin).host ? undefined : request.text().then((body) => {
    const { order, release } = Schema.decodeUnknownSync(Schema.fromJsonString(answerCommandSchema))(body)
    if (order) gate.order(order)
    if (release) gate.release()
    return new Response(gate.report())
  }))
  // A browser asks a proxy to tunnel a WebSocket and names the whole address of any other request. Both reach the same server.
  const front = createServer((client) => {
    client.once("data", (head: Buffer) => {
      const target = createConnection(browser.port!, LOOPBACK)
      tie(client, target)
      if (head.toString("latin1").startsWith("CONNECT ")) client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
      else target.write(head)
      client.pipe(target)
      target.pipe(client)
    })
  })
  await listen(front, { port: 0, host: LOOPBACK })
  const address = front.address()
  if (address === null || typeof address === "string") throw new Error("the answer gate bound no port")
  origin = `http://${LOOPBACK}:${address.port}`
  writeFileSync(answersOriginFile(root), `${origin}\n`)
}

/** Sends one command to a sandbox's gate and returns the state of the gate after it. */
export async function commandAnswerGate(root: string, command: AnswerCommand): Promise<string> {
  const file = Bun.file(answersOriginFile(root))
  if (!await file.exists()) throw new Error("this sandbox has no answer gate; start it with --answers")
  const response = await fetch((await file.text()).trim(), { method: "POST", body: JSON.stringify(command) })
  const text = await response.text()
  if (!response.ok) throw new Error(`the answer gate refused the command (${response.status}): ${text}`)
  return text
}
