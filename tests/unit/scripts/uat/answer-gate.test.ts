import { describe, expect, it } from "bun:test"
import { Effect } from "effect"
import { type RpcMessage, RpcSerialization } from "effect/rpc"

import { AnswerGate, gateRpcLane } from "../../../../scripts/uat/answer-gate.js"
import { layerMsgPack } from "../../../../src/protocol/rpc/rpc-msgpack.js"

const serialization = Effect.runSync(Effect.provide(RpcSerialization.RpcSerialization, layerMsgPack))

/** A client and a runtime with the gate between them. The runtime answers each request that reaches it with the request's id. */
function connect() {
  const gate = new AnswerGate()
  const client = serialization.makeUnsafe()
  const server = serialization.makeUnsafe()
  const reached: string[] = []
  const answers: unknown[] = []
  const bytes = (value: string | Uint8Array | undefined): Uint8Array => {
    if (!(value instanceof Uint8Array)) throw new TypeError("the serialization writes bytes")
    return value
  }
  const lane = gateRpcLane(gate, (frame) => { answers.push(...client.decode(frame)) }, (frame) => {
    // SAFETY: This test encoded each message below.
    for (const message of server.decode(frame) as RpcMessage.RequestEncoded[]) { // oxlint-disable-line typescript/consistent-type-assertions -- boundary: frames that this test encoded
      reached.push(String(message.id))
      lane.fromServer(bytes(server.encode({ _tag: "Exit", requestId: message.id, exit: { _tag: "Success", value: { answerTo: message.id, rows: [{ id: message.id }] } } })))
    }
  })
  const ask = (id: string, type: string) => {
    lane.fromClient(bytes(client.encode({ _tag: "Request", id, tag: "RuntimeQuery", payload: { type }, headers: [] })))
  }
  const answer = (id: string) => ({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value: { answerTo: id, rows: [{ id }] } } })
  return { gate, reached, answers, ask, answer }
}

describe("the UAT answer gate", () => {
  it("holds only the next answer of the named read, so a later one overtakes it whole", async () => {
    const { gate, answers, ask, answer } = connect()
    gate.order({ name: "transcriptSearch", hold: true, fail: false })
    ask("1", "gitSnapshot")
    ask("2", "transcriptSearch")
    ask("3", "transcriptSearch")
    expect(answers).toEqual([answer("1"), answer("3")])
    expect(gate.report()).toContain("transcriptSearch for")
    gate.release()
    await Promise.resolve()
    expect(answers).toEqual([answer("1"), answer("3"), answer("2")])
    expect(gate.report()).toContain("Held now: none")
    gate.order({ name: "gitSnapshot", hold: true, fail: false })
    gate.release()
    ask("4", "gitSnapshot")
    expect(answers.at(-1)).toEqual(answer("4"))
  })

  it("fails the named request once with the runtime's own error and never sends it to the runtime", async () => {
    const { gate, reached, answers, ask, answer } = connect()
    gate.order({ name: "transcriptSearch", hold: false, fail: true })
    ask("1", "transcriptSearch")
    await Promise.resolve()
    expect(reached).toEqual([])
    expect(answers).toEqual([{ _tag: "Exit", requestId: "1", exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "RuntimeProtocolError", message: expect.any(String), kind: "internal" } }] } }])
    ask("2", "transcriptSearch")
    expect(answers.at(-1)).toEqual(answer("2"))
  })

  it("lists the requests since the last report in the order that they were sent", () => {
    const { gate, ask } = connect()
    ask("1", "gitSnapshot")
    gate.report()
    ask("2", "transcriptSearch")
    ask("3", "gitSnapshot")
    ask("4", "transcriptSearch")
    expect(gate.report().split("in order:")[1]).toBe("\n  transcriptSearch x2\n  gitSnapshot")
    expect(gate.report()).toEndWith("in order: none")
  })

  it("keeps a held failure back until its release", async () => {
    const { gate, answers, ask } = connect()
    gate.order({ name: "gitSnapshot", hold: true, fail: true })
    ask("1", "gitSnapshot")
    await Promise.resolve()
    expect(answers).toEqual([])
    gate.release()
    await Promise.resolve()
    expect(answers).toHaveLength(1)
  })
})
