import { describe, expect, it } from "bun:test"
import { MalformedMessage, MAX_MESSAGE_BYTES } from "../../../../../../src/orchestration/modules/cloud-agents/messages/envelope.js"
import { MessageStream } from "../../../../../../src/orchestration/modules/cloud-agents/messages/message-stream.js"

const bytes = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text)

/** A side that keeps the name of each message that arrives, with the number of its bytes. */
function listener(arrived: string[]) {
  return new MessageStream((document, data) => { arrived.push(`${JSON.stringify(document)} ${data.byteLength}`) })
}
const arrival = (kind: string, size = 0): string => `{"kind":"${kind}"} ${size}`

/** Two sides whose frames wait until a test moves them, as a network does. */
function twoSides() {
  const arrived: string[] = []
  const left = new MessageStream(() => {})
  const right = listener(arrived)
  let toRight: Uint8Array<ArrayBuffer>[] = []
  let toLeft: Uint8Array<ArrayBuffer>[] = []
  const connect = (): void => {
    toRight = []
    toLeft = []
    const [taken, given] = [left.received, right.received]
    left.attach({ send: (frame) => { toRight.push(frame) } }, given)
    right.attach({ send: (frame) => { toLeft.push(frame) } }, taken)
  }
  const move = (frames = Number.POSITIVE_INFINITY): void => {
    for (let moved = 0; moved < frames && toRight.length > 0; moved += 1) right.receive(toRight.shift()!)
  }
  const confirm = (): void => { while (toLeft.length > 0) left.receive(toLeft.shift()!) }
  connect()
  return { arrived, left, right, connect, move, confirm, waiting: () => toRight.length }
}

describe("the ordered messages of a cloud machine", () => {
  it("delivers each message once when a socket drops before, between, and after its pieces", () => {
    const { arrived, left, connect, move, confirm, waiting } = twoSides()
    const size = 700 * 1024
    left.send({ kind: "first" })
    left.send({ kind: "large" }, new Uint8Array(size))
    // The first message and one piece of the second arrive. Their confirmations are lost with the socket.
    move(2)
    expect(arrived).toEqual([arrival("first")])
    connect()
    expect(waiting()).toBe(2)
    move()
    confirm()
    expect(arrived).toEqual([arrival("first"), arrival("large", size)])
    connect()
    expect(waiting()).toBe(0)
    left.send({ kind: "last" })
    move()
    expect(arrived.at(-1)).toBe(arrival("last"))
  })

  it("never replays a private payload when the socket drops before delivery", () => {
    const { arrived, left, connect, move } = twoSides()
    left.send({ kind: "access" }, bytes("temporary"), { once: true })
    connect()
    left.send({ kind: "next" })
    move()
    expect(arrived).toEqual([arrival("access"), arrival("next")])
  })

  it("takes a frame that arrives again for nothing", () => {
    const arrived: string[] = []
    const frames: Uint8Array<ArrayBuffer>[] = []
    const right = listener(arrived)
    const left = new MessageStream(() => {})
    left.attach({ send: (frame) => { frames.push(frame) } }, 0)
    left.send({ kind: "one" })
    left.send({ kind: "two" })
    for (const frame of [...frames, ...frames]) right.receive(frame)
    expect(arrived).toEqual([arrival("one"), arrival("two")])
  })

  it("keeps a message that was sent without a socket", () => {
    const { arrived, left, connect, move } = twoSides()
    left.detach()
    left.send({ kind: "later" })
    connect()
    move()
    expect(arrived).toEqual([arrival("later")])
  })

  it("holds back pieces that the other side did not confirm, so a large message does not fill the socket", () => {
    const { arrived, left, move, confirm, waiting } = twoSides()
    left.send({ kind: "large" }, new Uint8Array(20 * 1024 * 1024))
    const first = waiting()
    expect(first).toBeLessThan(40)
    move()
    expect(arrived).toEqual([])
    confirm()
    expect(waiting()).toBeGreaterThan(0)
    while (waiting() > 0) {
      move()
      confirm()
    }
    expect(arrived).toEqual([arrival("large", 20 * 1024 * 1024)])
  })

  it("sends the bytes unchanged beside their document", () => {
    const taken: number[][] = []
    const right = new MessageStream((_document, data) => { taken.push([...data]) })
    const left = new MessageStream(() => {})
    left.attach({ send: (frame) => { right.receive(frame) } }, 0)
    left.send({ kind: "data" }, new Uint8Array([1, 2, 0]))
    expect(taken).toEqual([[1, 2, 0]])
  })

  it("sends nothing of a message over the limit, and goes on", () => {
    const { arrived, left, move } = twoSides()
    expect(() => { left.send({ kind: "huge" }, new Uint8Array(MAX_MESSAGE_BYTES)) }).toThrow("over the limit")
    left.send({ kind: "next" })
    move()
    expect(arrived).toEqual([arrival("next")])
  })

  it("delivers a message whole when one of its pieces comes again as the last one", () => {
    const arrived: string[] = []
    const frames: Uint8Array<ArrayBuffer>[] = []
    const right = listener(arrived)
    const left = new MessageStream(() => {})
    left.attach({ send: (frame) => { frames.push(frame) } }, 0)
    const size = 300 * 1024
    left.send({ kind: "large" }, new Uint8Array(size))
    const [first, last] = frames
    if (!first || !last) throw new Error("The message must cross in two pieces.")
    right.receive(first)
    const forged = Uint8Array.from(first)
    forged[0] = 2
    right.receive(forged)
    expect(arrived).toEqual([])
    right.receive(last)
    expect(arrived).toEqual([arrival("large", size)])
  })

  it("refuses frames that no honest side sends", () => {
    const [piece, lastPiece, confirm] = [1, 2, 3]
    const wholePiece = 256 * 1024
    const frame = (kind: number, number: number, payload = "x"): Uint8Array<ArrayBuffer> => {
      const whole = new Uint8Array(9 + payload.length)
      new DataView(whole.buffer).setUint8(0, kind)
      new DataView(whole.buffer).setFloat64(1, number)
      whole.set(bytes(payload), 9)
      return whole
    }
    const hostile: [frame: Uint8Array<ArrayBuffer>, reason: string][] = [
      [new Uint8Array(3), "shorter than its header"],
      [frame(9, 1), "unknown kind"],
      [frame(lastPiece, 5), "piece is missing"],
      ...[0, -7, 1.5, Number.NaN].map((number): [Uint8Array<ArrayBuffer>, string] => [frame(lastPiece, number), "number that no piece has"]),
      ...[1, -5, Number.POSITIVE_INFINITY].map((number): [Uint8Array<ArrayBuffer>, string] => [frame(confirm, number, ""), "never sent"]),
      // Empty pieces would add nothing to the size of a message, so they could fill the memory below its limit.
      ...[0, 1, wholePiece - 1, wholePiece + 1].map((length): [Uint8Array<ArrayBuffer>, string] => [frame(piece, 1, "x".repeat(length)), "length that no piece has"]),
      ...[0, wholePiece + 1].map((length): [Uint8Array<ArrayBuffer>, string] => [frame(lastPiece, 1, "x".repeat(length)), "length that no piece has"]),
      [frame(lastPiece, 1, "\0\0\0\u0009{}"), "shorter than its document"],
      [frame(lastPiece, 1, "\0\0\0\u0001{"), "not JSON"],
    ]
    for (const [sent, reason] of hostile) {
      const refused = (): void => { twoSides().right.receive(sent) }
      expect(refused).toThrow(MalformedMessage)
      expect(refused).toThrow(reason)
    }
    expect(() => { twoSides().right.attach({ send: () => {} }, 7) }).toThrow(MalformedMessage)
  })
})
