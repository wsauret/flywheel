import { describe, expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Context, Effect, Layer, ManagedRuntime, Schema, type Scope, Stream } from "effect"
import { Rpc, RpcClient, type RpcClientError, RpcGroup, RpcServer } from "effect/rpc"
import { layerMsgPack } from "../../../../../src/protocol/rpc/rpc-msgpack.js"
import { Socket } from "effect/socket"

import { relaySocketServerLayer } from "../../../../../src/orchestration/modules/remote/relay-socket-server.js"
import { runtimeProtocolSocketServer } from "../../../../../src/orchestration/app-service/account/connections/runtime-protocol-socket-server.js"
import { socketProtocolLayer } from "../../../../../src/protocol/client/runtime/socket-protocol.js"
import { sealedSocket, type SealedIdentity } from "../../../../../src/protocol/modules/remote/sealed-socket.js"
import { asKeyPair, ownedBytes } from "../../../../../src/protocol/modules/remote/relay-protocol.js"
import type { RemoteAccess } from "../../../../../src/orchestration/modules/remote/remote-access.js"
import type { RuntimeRemoteView } from "../../../../../src/protocol/modules/remote.js"
import { createLinkedFiles, type LinkedFilesService } from "../../../../../src/orchestration/app-service/projections/files/linked-files.js"
import { LINKED_FILE_PIECE_BYTES, LinkedFileQuerySchema, LinkedFileResultSchema } from "../../../../../src/protocol/transcript/linked-file-protocol-types.js"
import { linkedFileTransfer } from "../../../../../webview/src/app/files/linked-file.js"
import { canonicalTestDirectory, projectFolders, temporaryDirectories } from "../../../../helpers/directories.js"
import { runtimeQuery } from "../../../../helpers/runtime-dispatch.js"
import { stringRequestId } from "../../../../../src/protocol/rpc/rpc-request-id.js"

/** The handler that receives the accepted device channels of a remote access. */
type RemoteChannelAccept = Parameters<RemoteAccess["acceptChannels"]>[0]

/** The relay placement of the protocol server is a `SocketServer` whose
 *  accepts come from the remote-access service. These tests hand it in-memory
 *  sockets in place of sealed relay channels and check the three shapes the
 *  protocol is made of, plus the count the idle reaper reads. */

const temporaryDirectory = temporaryDirectories()

class ProbeError extends Schema.TaggedError<ProbeError>()("ProbeError", { message: Schema.String }) {}

const ProbeRpc = RpcGroup.make(
  Rpc.make("Echo", { payload: Schema.Struct({ text: Schema.String }), success: Schema.String, error: ProbeError }),
  Rpc.make("Piece", { payload: LinkedFileQuerySchema, success: LinkedFileResultSchema, error: ProbeError }),
  Rpc.make("Boom", { success: Schema.Void, error: ProbeError }),
  Rpc.make("Ticks", { payload: Schema.Struct({ count: Schema.Number }), success: Schema.Number, error: ProbeError, stream: true }),
  Rpc.make("Pages", { payload: Schema.Struct({ count: Schema.Number }), success: Schema.String, error: ProbeError, stream: true }),
)

/** The linked files of the one session that a test puts files in. */
let linkedFiles: LinkedFilesService | undefined

const probeHandlers = ProbeRpc.toLayer(Effect.succeed(ProbeRpc.of({
  Piece: (query) => Effect.promise(async () => await linkedFiles?.read(query) ?? { kind: "refused" as const, reason: "missing" as const }),
  Echo: ({ text }) => Effect.succeed(`echo:${text}`),
  Boom: () => Effect.fail(new ProbeError({ message: "boom" })),
  Ticks: ({ count }) => Stream.range(1, count),
  // One 16 KiB page per chunk, so a few pages fill the runtime's stream window.
  Pages: ({ count }) => Stream.range(1, count).pipe(Stream.rechunk(1), Stream.map((page) => `${page}:`.padEnd(16 * 1024, "x"))),
})))

const VIEW: RuntimeRemoteView = { relayUrl: "wss://relay.example.test", connection: "connected", devices: [], attachedClients: 0, pairing: null, lastError: null, pushPublicKey: null, projects: [], processInitiation: "unavailable" }

/** The service the layer registers with, reduced to the accept seam. */
function fakeRemote() {
  let accept: RemoteChannelAccept | undefined
  const remote: Pick<RemoteAccess, "acceptChannels" | "view"> = {
    view: () => VIEW,
    acceptChannels(handler) {
      accept = handler
      return () => { accept = undefined }
    },
  }
  return { remote, accept: () => accept }
}

/** One direction of an in-memory pipe. Not a `TransformStream`: closing a
 *  transform's writer waits for a reader that a disposed peer no longer runs,
 *  which hangs disposal. These streams settle their close at once, as a real
 *  socket does. */
function pipe() {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined
  let closed = false
  const settle = (action: () => void) => {
    if (closed) return
    closed = true
    try {
      action()
    } catch {
      // The reader already went away.
    }
  }
  const readable = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
    },
    cancel() {
      closed = true
    },
  })
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      if (!closed) controller?.enqueue(chunk)
    },
    close() {
      settle(() => controller?.close())
    },
    abort(reason) {
      settle(() => controller?.error(reason))
    },
  })
  return { readable, writable }
}

/** Two sockets over crossed in-memory pipes: the one the server accepts and
 *  the one the client dials. */
async function socketPair(): Promise<{ server: Socket.Socket; client: Layer.Layer<Socket.Socket> }> {
  const toServer = pipe()
  const toClient = pipe()
  const server = await Effect.runPromise(Socket.fromTransformStream(Effect.succeed({ readable: toServer.readable, writable: toClient.writable })))
  const client = Layer.effect(Socket.Socket)(Socket.fromTransformStream(Effect.succeed({ readable: toClient.readable, writable: toServer.writable })))
  return { server, client }
}

async function registered(accept: () => RemoteChannelAccept | undefined): Promise<RemoteChannelAccept> {
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline) {
    const handler = accept()
    if (handler) return handler
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error("the layer did not register an accept handler")
}

async function sealedIdentity(role: "runtime" | "device"): Promise<SealedIdentity> {
  const pair = asKeyPair(await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]))
  return { role, publicKey: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)), sign: async (bytes) => new Uint8Array(await crypto.subtle.sign("Ed25519", pair.privateKey, ownedBytes(bytes))) }
}

/** Serves the probe over a sealed relay channel and runs one client program
 *  through the device's end of it. */
async function withSealedServer<A>(run: (client: RpcClient.RpcClient<RpcGroup.Rpcs<typeof ProbeRpc>, RpcClientError.RpcClientError>) => Effect.Effect<A, unknown, Scope.Scope>): Promise<A> {
  const runtime = await sealedIdentity("runtime")
  const device = await sealedIdentity("device")
  const { remote, accept } = fakeRemote()
  const server = ManagedRuntime.make(RpcServer.layer(ProbeRpc).pipe(
    Layer.provide(probeHandlers),
    Layer.provide(runtimeProtocolSocketServer),
    Layer.provide(layerMsgPack),
    Layer.provide(relaySocketServerLayer({ remote })),
  ))
  try {
    await server.runPromise(Effect.void)
    const handler = await registered(accept)
    const pair = await socketPair()
    void handler(sealedSocket(pair.server, runtime, { kind: "paired", publicKey: device.publicKey }).socket, { id: "dev", label: "phone", publicKey: "k", pairedAt: 0 })
    const sealedClient = Layer.effect(Socket.Socket)(Effect.map(Layer.build(pair.client).pipe(Effect.map((context) => Context.get(context, Socket.Socket))), (inner) => sealedSocket(inner, device, { kind: "paired", publicKey: runtime.publicKey }).socket))
    const client = ManagedRuntime.make(socketProtocolLayer().pipe(Layer.provide(sealedClient), Layer.provide(layerMsgPack)))
    try {
      return await client.runPromise(Effect.scoped(Effect.flatMap(RpcClient.make(ProbeRpc, { generateRequestId: stringRequestId }), run)))
    } finally {
      await client.dispose()
    }
  } finally {
    await server.dispose()
  }
}

describe("runtime protocol over a relay channel", () => {
  test("carries a unary call, a typed failure, and a stream through a sealed channel", async () => {
    // A sealed writer must allow the client's initial ping before the reader starts.
    const outcome = await withSealedServer((rpc) => Effect.gen(function*() {
      const echo = yield* rpc.Echo({ text: "hello" })
      const boom = yield* Effect.flip(rpc.Boom())
      const ticks = yield* Stream.runCollect(rpc.Ticks({ count: 5 }))
      return { echo, boom, ticks: [...ticks] }
    }))
    expect(outcome.echo).toBe("echo:hello")
    expect(outcome.boom).toMatchObject({ _tag: "ProbeError", message: "boom" })
    expect(outcome.ticks).toEqual([1, 2, 3, 4, 5])
  })

  test("carries a linked file through a sealed channel in pieces, with other calls answered between them", async () => {
    const root = canonicalTestDirectory(temporaryDirectory("sealed-file-"))
    const content = Buffer.alloc(LINKED_FILE_PIECE_BYTES * 3 + 7, "a period that fits no piece")
    await writeFile(join(root, "report.bin"), content)
    linkedFiles = createLinkedFiles({ directories: { ...projectFolders(root), userDataRoot: join(root, "account") }, directoryOf: async () => root })
    try {
      const order: string[] = []
      const outcome = await withSealedServer((rpc) => Effect.promise(() => {
        const answered = (text: string) => Effect.runPromise(rpc.Echo({ text })).then((answer) => { order.push(answer) })
        const echoes: Promise<void>[] = []
        const transfer = linkedFileTransfer({ query: runtimeQuery({ linkedFile: (query) => Effect.runPromise(rpc.Piece(query)) }) }, { sessionId: "chat", blockId: "text:1", path: "report.bin" })
        return transfer.read(new AbortController().signal, ({ received }) => {
          order.push(`received:${received}`)
          echoes.push(answered(String(received)))
        }).then(async (result) => { await Promise.all(echoes); return result })
      }))
      expect(outcome?.kind === "ready" && content.equals(outcome.file.bytes)).toBe(true)
      const pieces = [1, 2, 3].map((count) => LINKED_FILE_PIECE_BYTES * count)
      expect(order.filter((entry) => entry.startsWith("received:"))).toEqual([...pieces, content.byteLength].map((size) => `received:${size}`))
      // Each message sent as a piece arrived is answered before the piece after the next one.
      for (const [index, size] of pieces.slice(0, 2).entries()) expect(order.indexOf(`echo:${size}`)).toBeLessThan(order.indexOf(`received:${[...pieces, content.byteLength][index + 2]}`))
    } finally {
      linkedFiles = undefined
    }
  })

  test("counts a channel until its handler ends and unregisters on server shutdown", async () => {
    const { remote, accept } = fakeRemote()
    const counts: number[] = []
    const server = ManagedRuntime.make(RpcServer.layer(ProbeRpc).pipe(
      Layer.provide(probeHandlers),
      Layer.provide(runtimeProtocolSocketServer),
      Layer.provide(layerMsgPack),
      Layer.provide(relaySocketServerLayer({ remote, onConnectionCountChanged: (open) => { counts.push(open) } })),
    ))
    let handled: Promise<void>
    try {
      await server.runPromise(Effect.void)
      const handler = await registered(accept)
      const pair = await socketPair()
      handled = handler(pair.server, { id: "dev", label: "phone", publicKey: "k", pairedAt: 0 })
      const client = ManagedRuntime.make(socketProtocolLayer().pipe(Layer.provide(pair.client), Layer.provide(layerMsgPack)))
      try {
        await client.runPromise(Effect.scoped(Effect.flatMap(RpcClient.make(ProbeRpc, { generateRequestId: stringRequestId }), (rpc) => rpc.Echo({ text: "x" }))))
        expect(counts).toEqual([1])
      } finally {
        await client.dispose()
      }
    } finally {
      await server.dispose()
    }
    await handled
    expect(counts).toEqual([1, 0])
    expect(accept()).toBeUndefined()
  })

  test("answers a query through a sealed channel while a stream holds at the window", async () => {
    // A consumer that takes nothing leaves a full window of pages
    // unacknowledged, so the stream holds. The hold must not keep the sealed
    // writer's lock, or the reply waits behind the held stream.
    const outcome = await withSealedServer((rpc) => Effect.gen(function*() {
      const pages = yield* rpc.Pages({ count: 40 }, { asQueue: true, streamBufferSize: 1 })
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)))
      const echo = yield* rpc.Echo({ text: "during a hold" })
      // Draining releases the held stream, so every page still arrives.
      const received = yield* Stream.runCount(Stream.fromQueue(pages))
      return { echo, received }
    }))
    expect(outcome).toEqual({ echo: "echo:during a hold", received: 40 })
  })

  test("serves beside a local transport of the same protocol", async () => {
    // The socket-server protocol layer is one memoized object. Merged as is, a
    // second serving reuses the first build and its transport never runs; this
    // is how the ide server and the worker server compose the relay beside
    // their local transport, so the composition is held here.
    const { remote, accept } = fakeRemote()
    const local = RpcServer.layer(ProbeRpc).pipe(
      Layer.provide(probeHandlers),
      Layer.provide(runtimeProtocolSocketServer),
      Layer.provide(layerMsgPack),
      Layer.provide(relaySocketServerLayer({ remote: fakeRemote().remote })),
    )
    const relay = RpcServer.layer(ProbeRpc).pipe(
      Layer.provide(probeHandlers),
      Layer.provide(Layer.fresh(runtimeProtocolSocketServer)),
      Layer.provide(layerMsgPack),
      Layer.provide(relaySocketServerLayer({ remote })),
    )
    const server = ManagedRuntime.make(Layer.merge(local, relay))
    try {
      await server.runPromise(Effect.void)
      expect(await registered(accept)).toBeDefined()
    } finally {
      await server.dispose()
    }
  })
})
