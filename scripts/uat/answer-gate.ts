import { Effect, Schema } from "effect"
import { type RpcMessage, RpcSerialization } from "effect/rpc"

import { layerMsgPack } from "../../src/protocol/rpc/rpc-msgpack.js"
import { RuntimeProtocolError } from "../../src/protocol/rpc/runtime-protocol-schemas.js"

/** The reason that a client shows for an answer that the gate failed. */
export const FAILED_ANSWER = "The test harness failed this answer."

/** What a tester ordered for the next request of one name. */
interface AnswerOrder {
  readonly name: string
  readonly hold: boolean
  readonly fail: boolean
}

/** What becomes of one request. `released` is absent when its answer does not wait. */
interface AnswerFate {
  readonly fail: boolean
  readonly released?: Promise<void>
}

/** Decides, for the clients of one sandbox, which answers arrive late or
 *  fail. Each order takes the next request of its name, and every other
 *  request passes, so a later answer can overtake a held one. */
export class AnswerGate {
  #orders: AnswerOrder[] = []
  #held: { readonly name: string; readonly since: number; readonly release: () => void }[] = []
  /** How often each name was requested since the last report, in the order of the first request. */
  #requested = new Map<string, number>()

  order(order: AnswerOrder): void {
    this.#orders.push(order)
  }

  /** Takes one request, and spends the oldest order for its name. */
  take(name: string): AnswerFate {
    this.#requested.set(name, (this.#requested.get(name) ?? 0) + 1)
    const order = this.#orders.find((candidate) => candidate.name === name)
    if (order === undefined) return { fail: false }
    this.#orders = this.#orders.filter((candidate) => candidate !== order)
    if (!order.hold) return { fail: order.fail }
    const { promise, resolve } = Promise.withResolvers<void>()
    this.#held.push({ name, since: Date.now(), release: resolve })
    return { fail: order.fail, released: promise }
  }

  /** Lets every held answer go, oldest first, and drops the orders that no
   *  request took, so that none surprises a later action. */
  release(): void {
    this.#orders = []
    for (const { release } of this.#held.splice(0)) release()
  }

  /** The orders that no request took yet, the held answers, and the names
   *  that the clients requested since the last report, in the order that they
   *  sent them. One action can send several, and a page that it leads to sends many more after them. */
  report(): string {
    const requested = [...this.#requested]
    this.#requested = new Map()
    const list = (rows: readonly string[]) => rows.length === 0 ? " none" : rows.map((row) => `\n  ${row}`).join("")
    return [
      `Waiting for a request:${list(this.#orders.map(({ name, hold, fail }) => `${name} (${[hold && "hold", fail && "fail"].filter(Boolean).join(", ")})`))}`,
      `Held now:${list(this.#held.map(({ name, since }) => `${name} for ${((Date.now() - since) / 1000).toFixed(1)}s`))}`,
      `Requests since the last report, in order:${list(requested.map(([name, count]) => count === 1 ? name : `${name} x${count}`))}`,
    ].join("\n")
  }
}

const serialization = Effect.runSync(Effect.provide(RpcSerialization.RpcSerialization, layerMsgPack))
const failedExit: RpcMessage.ResponseExitEncoded["exit"] = {
  _tag: "Failure",
  cause: [{ _tag: "Fail", error: Schema.encodeSync(RuntimeProtocolError)(new RuntimeProtocolError({ message: FAILED_ANSWER, kind: "internal" })) }],
}

/** A query or a mutation goes by its own type. Other calls, such as the event stream, are not single answers. */
function requestName(request: RpcMessage.RequestEncoded): string | undefined {
  const { payload } = request
  return typeof payload === "object" && payload !== null && "type" in payload && typeof payload.type === "string" ? payload.type : undefined
}

export interface RpcLane {
  readonly fromClient: (bytes: Uint8Array) => void
  readonly fromServer: (bytes: Uint8Array) => void
}

/** Stands between one client and the runtime on one protocol connection. It
 *  writes every message again with its own encoder, because the encoding of a
 *  message refers to earlier ones and a held message leaves that order. A
 *  request that fails never reaches the runtime, so a failed mutation changes
 *  nothing. */
export function gateRpcLane(gate: AnswerGate, toClient: (bytes: Uint8Array) => void, toServer: (bytes: Uint8Array) => void): RpcLane {
  const client = serialization.makeUnsafe()
  const server = serialization.makeUnsafe()
  const held = new Map<string | number, Promise<void>>()
  const send = (parser: typeof client, write: (bytes: Uint8Array) => void, message: RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded) => {
    const encoded = parser.encode(message)
    if (encoded instanceof Uint8Array) write(encoded)
  }
  return {
    fromClient(bytes) {
      // SAFETY: Both ends of this connection are Flywheel builds, which write only these messages.
      for (const message of client.decode(bytes) as readonly RpcMessage.FromClientEncoded[]) { // oxlint-disable-line typescript/consistent-type-assertions -- boundary: decoded wire frames of a Flywheel client
        const name = message._tag === "Request" ? requestName(message) : undefined
        if (message._tag === "Request" && name !== undefined) {
          const fate = gate.take(name)
          if (fate.fail) {
            void Promise.resolve(fate.released).then(() => { send(client, toClient, { _tag: "Exit", requestId: message.id, exit: failedExit }) })
            continue
          }
          if (fate.released) held.set(message.id, fate.released)
        }
        send(server, toServer, message)
      }
    },
    fromServer(bytes) {
      // SAFETY: As above.
      for (const message of server.decode(bytes) as readonly RpcMessage.FromServerEncoded[]) { // oxlint-disable-line typescript/consistent-type-assertions -- boundary: decoded wire frames of a Flywheel runtime
        const released = message._tag === "Exit" ? held.get(message.requestId) : undefined
        if (released === undefined || message._tag !== "Exit") {
          send(client, toClient, message)
          continue
        }
        held.delete(message.requestId)
        void released.then(() => { send(client, toClient, message) })
      }
    },
  }
}
