import { beforeAll, describe, expect, test } from "bun:test"

import { connectScriptedSocket, framesOf } from "../../../../helpers/scripted-process-socket.js"

const decodeMessage = (value: unknown): { readonly value: string } | undefined => {
  if (typeof value !== "object" || value === null || !("value" in value) || typeof value.value !== "string") return undefined
  return { value: value.value }
}

/** A socket endpoint whose peer the test writes to, with every message it
 *  delivered and the reason it closed, if it did. */
async function receiver(limits: { readonly maxFrameBytes?: number; readonly maxMessageBytes?: number } = {}) {
  const connection = await connectScriptedSocket<{ value: string }, { value: string }>({
    ...limits,
    decode: decodeMessage,
    wire: { write: (bytes) => bytes.byteLength },
  })
  const received: { readonly value: string }[] = []
  const closes: string[] = []
  connection.endpoint.onMessage((message) => { received.push(message) })
  connection.endpoint.onClose((reason) => { closes.push(reason.message) })
  return { connection, received, closes }
}

describe("internal process channel framing", () => {
  test("decodes fragmented and coalesced length-prefixed MessagePack frames", async () => {
    const { connection, received, closes } = await receiver({ maxFrameBytes: 64 })
    const [first] = await framesOf({ value: "first" })
    const [second] = await framesOf({ value: "second" })
    if (!first || !second) throw new Error("expected one frame per message")
    const bytes = Buffer.concat([first, second])

    connection.receive(bytes.subarray(0, 2))
    connection.receive(bytes.subarray(2, first.length + 3))
    connection.receive(bytes.subarray(first.length + 3))
    expect(received).toEqual([{ value: "first" }, { value: "second" }])
    expect(closes).toEqual([])
  })

  test("a frame larger than the channel limit is refused and the endpoint closes", async () => {
    const { connection, received, closes } = await receiver({ maxFrameBytes: 4 })
    connection.receive(new Uint8Array([0, 0, 0, 6]))

    expect(closes).toEqual(["internal process endpoint received an invalid frame"])
    expect(received).toEqual([])
  })

  test("a message the decoder refuses closes the endpoint before delivery", async () => {
    const { connection, received, closes } = await receiver({ maxFrameBytes: 64 })
    for (const frame of await framesOf({ wrong: true })) connection.receive(frame)

    expect(closes).toEqual(["internal process endpoint received an invalid frame"])
    expect(received).toEqual([])
  })

  test("splits a message larger than one frame and reassembles it in order", async () => {
    const { connection, received } = await receiver({ maxFrameBytes: 8 })
    const value = "a message far longer than eight bytes of frame"
    const frames = await framesOf({ value }, { maxFrameBytes: 8 })
    expect(frames.length).toBeGreaterThan(3)
    for (const frame of frames) expect(frame.byteLength).toBeLessThanOrEqual(4 + 1 + 8)
    for (const frame of frames) connection.receive(frame)
    expect(received).toEqual([{ value }])
  })

  test("bounds reassembly by the message ceiling, not the frame size", async () => {
    const value = "a message far longer than eight bytes of frame"
    const { connection, received, closes } = await receiver({ maxFrameBytes: 8, maxMessageBytes: 16 })
    for (const frame of await framesOf({ value }, { maxFrameBytes: 8 })) connection.receive(frame)

    expect(closes).toEqual(["internal process endpoint received an invalid frame"])
    expect(received).toEqual([])
  })
})

describe("socket endpoint backpressure", () => {
  let frameBytes = 0
  beforeAll(async () => { frameBytes = (await framesOf({ value: "x" }))[0]!.byteLength })

  function heldSocket() {
    let held = true
    const written: number[] = []
    return {
      written,
      release() { held = false },
      wire: {
        write(bytes: Uint8Array) {
          if (held) return 0
          written.push(bytes.byteLength)
          return bytes.byteLength
        },
        end() {},
      },
    }
  }

  test("sends wait for drain in order even when a smaller message would fit first", async () => {
    const wide = { value: "x".repeat(30) }
    const large = (await framesOf(wide))[0]!.byteLength
    expect(large).toBeGreaterThanOrEqual(2 * frameBytes)
    const io = heldSocket()
    const connection = await connectScriptedSocket<{ value: string }, { value: string }>({
      wire: io.wire, decode: decodeMessage, maxFrameBytes: 64, maxMessageBytes: 64, maxQueuedBytes: large,
    })
    const held = connection.endpoint.send({ value: "x" })
    // The first message holds its bytes in the queue: the second does not
    // fit beside it, and the third does.
    const sends = [held, connection.endpoint.send(wide), connection.endpoint.send({ value: "x" })]
    let settled = 0
    const flushed = Promise.all(sends.map((send) => send.then(() => { settled += 1 })))
    await new Promise((resolve) => setImmediate(resolve))
    expect(settled).toBe(0)

    io.release()
    connection.drain()
    await flushed
    expect(io.written).toEqual([frameBytes, large, frameBytes])
  })

  test("a lost peer settles every waiting send with the close reason", async () => {
    const io = heldSocket()
    const connection = await connectScriptedSocket<{ value: string }, { value: string }>({
      wire: io.wire, decode: decodeMessage, maxFrameBytes: 64, maxMessageBytes: 64, maxQueuedBytes: frameBytes,
    })
    const outcomes = Promise.allSettled([connection.endpoint.send({ value: "x" }), connection.endpoint.send({ value: "x" })])
    await new Promise((resolve) => setImmediate(resolve))
    connection.lost()
    for (const outcome of await outcomes) {
      expect(outcome.status).toBe("rejected")
      if (outcome.status === "rejected") expect(String(outcome.reason)).toContain("internal process endpoint peer closed")
    }
  })

  test("a message over the ceiling fails only its own send and leaves the endpoint open", async () => {
    const io = heldSocket()
    io.release()
    const connection = await connectScriptedSocket<{ value: string }, { value: string }>({
      wire: io.wire, decode: decodeMessage, maxFrameBytes: 16, maxMessageBytes: 16, maxQueuedBytes: 64,
    })
    await expect(connection.endpoint.send({ value: "far too long for sixteen bytes" })).rejects.toThrow("exceeds 16 bytes")
    await connection.endpoint.send({ value: "ok" })
    expect(io.written).toHaveLength(1)
  })

  test("a message wider than the queue goes alone once the queue is empty", async () => {
    const io = heldSocket()
    io.release()
    const connection = await connectScriptedSocket<{ value: string }, { value: string }>({
      wire: io.wire, decode: decodeMessage, maxFrameBytes: 8, maxMessageBytes: 1024, maxQueuedBytes: 16,
    })
    await connection.endpoint.send({ value: "a message wider than the whole queue bound" })
    expect(io.written.length).toBeGreaterThan(1)
  })
})
