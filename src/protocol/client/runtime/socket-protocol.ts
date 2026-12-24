import { Cause, Effect, Layer, Result } from "effect"
import { RpcClient, RpcClientError, type RpcMessage, RpcSerialization } from "effect/rpc"
import { Socket } from "effect/socket"
import { RuntimeLaneLost } from "./connection-failures.js"

/** The RPC client's transport over the current `Socket`, with no liveness
 *  clock of its own.
 *
 *  Effect's `RpcClient.layerProtocolSocket` is this same pump plus a pinger:
 *  it writes a request-level ping every five seconds by default and fails the
 *  whole socket when no frame has arrived by the next tick. That clock can be
 *  slowed but not removed, and five seconds is less than a phone on a relay takes to
 *  answer while it is painting a turn: the pong sits behind the frames it is
 *  decrypting and rendering, the socket is declared dead, and a healthy lane
 *  reconnects from scratch about once a minute. The lane already has one
 *  liveness authority, the runtime heartbeat and the client's silence deadline
 *  (ARCH-PROTOCOL-021), and a second, stricter one only manufactures failures.
 *
 *  This layer is that protocol with the pinger removed and one addition: the
 *  same serialization, the same request-to-client routing, and the same
 *  broadcast of a socket failure to every client so an in-flight request and
 *  the event subscription fail together, which here also reaches a client
 *  that has a request but is not registered yet. Recovery belongs to the
 *  reconnecting connection above, which disposes this whole runtime and builds
 *  a new one, so the protocol makes no attempt to redial on its own either. A
 *  pong that a server still sends is ignored.
 *
 *  `supportsAck` stays true. `RpcClient` then sends one `Ack` for each stream
 *  chunk, in chunk order, after the chunk enters its bounded stream buffer. A
 *  chunk that waits for room there waits in a fiber of its own, so a stream
 *  whose consumer lags does not hold the other frames of the lane.
 *  The runtime's server protocol counts each `Ack` as credit for its stream
 *  byte window, so a client without them stalls its lane at the window. The
 *  counterpart that keeps this contract on the runtime side is
 *  `src/orchestration/app-service/account/connections/runtime-protocol-socket-server.ts`
 *  (ARCH-PROTOCOL-022). */

type FromServer = RpcMessage.FromServerEncoded
type FromClient = RpcMessage.FromClientEncoded

export interface SocketProtocolOptions {
  /** Called once a request's frame is written to an open socket: the
   *  socket's writer waits for the socket to open (and, over the relay, for
   *  the sealed channel to establish) before it writes. The connection
   *  opens a lane when its event subscription is written. */
  readonly onRequestWritten?: (request: Extract<FromClient, { readonly _tag: "Request" }>) => void
}

/** The RPC client's `Protocol` service over the current `Socket` and
 *  `RpcSerialization`. Build it afresh for every attach: a socket is acquired
 *  when its layer is built, and a dead one is never retried. */
export function socketProtocolLayer(options: SocketProtocolOptions = {}): Layer.Layer<RpcClient.Protocol, never, Socket.Socket | RpcSerialization.RpcSerialization> {
  return Layer.effect(RpcClient.Protocol)(RpcClient.Protocol.make(Effect.fnUntraced(function*(writeResponse, clientIds) {
    const socket = yield* Socket.Socket
    const serialization = yield* RpcSerialization.RpcSerialization
    const requestClientMap = new Map<string | number, number>()
    const writer = yield* socket.writer
    const parser = serialization.makeUnsafe()
    let currentError: RpcClientError.RpcClientError | undefined

    // `RpcClient` registers a client in a fiber of its own, so a request can
    // wait on a socket that fails before its client is in `clientIds`. The
    // protocol keeps a response for such a client until it registers.
    const broadcast = (response: FromServer) => {
      const written = Effect.forEach(new Set([...clientIds, ...requestClientMap.values()]), (clientId) => writeResponse(clientId, response), { discard: true })
      if (response._tag !== "Defect" && response._tag !== "ClientProtocolError") return written
      // A terminal response ends every request, so none keeps a route to a
      // client that ends with it.
      requestClientMap.clear()
      return Effect.uninterruptible(written)
    }

    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: a frame that the RPC serialization parser decoded from the runtime socket
    const deliver = (response: unknown): Effect.Effect<void> => {
      // SAFETY: The RPC serialization parser validates the server frame before
      // it returns the decoded protocol message.
      const message = response as FromServer // oxlint-disable-line typescript/consistent-type-assertions -- boundary: decoded wire frame from the runtime's RPC server
      if (message._tag === "Pong") return Effect.void
      if ("requestId" in message) {
        const clientId = requestClientMap.get(message.requestId)
        // The runtime still answers a request that its caller interrupted.
        if (clientId === undefined) return Effect.void
        if (message._tag === "Exit") requestClientMap.delete(message.requestId)
        return writeResponse(clientId, message)
      }
      return broadcast(message)
    }

    const onMessage = (data: string | Uint8Array): Effect.Effect<void> => {
      let responses: ReadonlyArray<unknown>
      try {
        responses = parser.decode(data)
      } catch (defect) {
        return broadcast({ _tag: "ClientProtocolError", error: new RpcClientError.RpcClientError({ reason: new RpcClientError.RpcClientDefect({ message: "Error decoding message", cause: defect }) }) })
      }
      return Effect.forEach(responses, deliver, { discard: true })
    }

    // Every close fails the pull, a clean one included, so to the requests
    // still waiting on the socket a clean close is a failure like any other.
    yield* Effect.gen(function*() {
      const { pull } = yield* socket.reader
      while (true) {
        const frames = yield* pull
        for (const frame of frames) yield* onMessage(frame)
      }
    }).pipe(
      Effect.scoped,
      // A read that ends with no typed error, by a defect such as a relay
      // channel that breaks under a dropped connection, or by interruption,
      // stopped reading the socket all the same: the lane is gone, and each
      // request on it was lost with the lane. The cause stays inside, so a
      // lane-end record still names what ended the lane.
      Effect.tapCause((cause) => {
        const error = Cause.findError(cause)
        currentError = new RpcClientError.RpcClientError({
          reason: Result.isSuccess(error) ? error.success.reason : new RpcClientError.RpcClientDefect({ message: "the socket stopped", cause: new RuntimeLaneLost(Cause.squash(cause)) }),
        })
        return broadcast({ _tag: "ClientProtocolError", error: currentError })
      }),
      Effect.ignore,
      Effect.forkScoped,
    )

    const write = (request: FromClient) => Effect.suspend(() => {
      const encoded = parser.encode(request)
      if (encoded === undefined) return Effect.void
      return Effect.mapError(writer.write(encoded), (error) => new RpcClientError.RpcClientError({ reason: error.reason }))
    })

    return {
      send(clientId: number, request: FromClient) {
        if (currentError) return Effect.fail(currentError)
        if (request._tag === "Interrupt") requestClientMap.delete(request.requestId)
        if (request._tag !== "Request") return write(request)
        requestClientMap.set(request.id, clientId)
        return write(request).pipe(
          Effect.onError(() => Effect.sync(() => requestClientMap.delete(request.id))),
          Effect.tap(() => Effect.sync(() => options.onRequestWritten?.(request))),
        )
      },
      supportsAck: true,
      supportsTransferables: false,
      codecFor: serialization.codecFor,
    }
  })))
}
