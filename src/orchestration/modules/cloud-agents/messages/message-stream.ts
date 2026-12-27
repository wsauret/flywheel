/** The ordered messages of one side of a connection, across every socket that carries it.
 *
 *  Each message crosses in numbered pieces. The receiver takes a piece only when it is the next one, so a piece that
 *  crosses twice has no effect, and the sender keeps each piece until the receiver confirmed it. After a dropped socket
 *  the two sides tell each other the last piece that they took, and the rest is sent again. So a request never runs
 *  twice and an answer arrives once, without a rule for each kind of message (ARCH-TOOLS-094). */

import { decodeEnvelope, encodeEnvelope, MalformedMessage, MAX_MESSAGE_BYTES, type Json } from "./envelope.js"

/** The payload of each piece but the last of a message, which holds the rest. A proxy between the two sides can refuse a
 *  larger frame. */
const PIECE_BYTES = 256 * 1024
/** How many unconfirmed bytes a socket is given, so that a large message does not hold up the word that the peer lives. */
const WINDOW_BYTES = 8 * 1024 * 1024
const HEADER_BYTES = 9

const FRAME = { piece: 1, lastPiece: 2, confirm: 3, beat: 4 } as const

/** A socket that is open, as a stream writes to it. */
export interface Wire {
  send(frame: Uint8Array<ArrayBuffer>): void
}

interface Piece {
  readonly number: number
  readonly frame: Uint8Array<ArrayBuffer>
}

function frameOf(kind: number, number: number, payload?: Uint8Array): Uint8Array<ArrayBuffer> {
  const frame = new Uint8Array(HEADER_BYTES + (payload?.byteLength ?? 0))
  const view = new DataView(frame.buffer)
  view.setUint8(0, kind)
  view.setFloat64(1, number)
  if (payload) frame.set(payload, HEADER_BYTES)
  return frame
}

/** Takes one message of the peer. Its document is what the peer wrote, which no schema checked. */
type Deliver = (document: Json, bytes: Uint8Array<ArrayBuffer>) => void

export class MessageStream<Sent extends { readonly kind: string }> {
  readonly #deliver: Deliver
  #wire: Wire | undefined
  /** The number of the last piece that was made. */
  #made = 0
  /** Every piece that the peer did not confirm, in order, and how many of them this socket was given. */
  #unconfirmed: Piece[] = []
  #given = 0
  #givenBytes = 0
  #received = 0
  #parts: Uint8Array[] = []
  #partBytes = 0

  /** `deliver` takes each whole message once and in order. An error that it throws leaves `receive`. */
  constructor(deliver: Deliver) {
    this.#deliver = deliver
  }

  /** The number of the last piece that arrived, which the peer needs to continue on another socket. */
  get received(): number { return this.#received }

  /** Whether the peer confirmed all that this side sent, so that a live view can send its newest state. */
  get idle(): boolean { return this.#wire !== undefined && this.#unconfirmed.length === 0 }

  /** Continues on `wire`. `peerReceived` is the last piece that the peer took.
   *  @throws {MalformedMessage} When the peer names a piece that it cannot have. */
  attach(wire: Wire, peerReceived: number): void {
    const first = this.#unconfirmed[0]?.number ?? this.#made + 1
    if (peerReceived < first - 1 || peerReceived > this.#made) throw new MalformedMessage("The other side names a piece that it cannot have received.")
    this.#confirm(peerReceived)
    this.#wire = wire
    this.#given = 0
    this.#givenBytes = 0
    this.#give()
  }

  detach(): void { this.#wire = undefined }

  /** Sends `document` and the bytes that it speaks of, as one message.
   *  @throws {Error} When the message is over the limit. Nothing of it was sent then. */
  send(document: Sent, bytes?: Uint8Array, options?: { readonly once: true }): void {
    const message = encodeEnvelope(document, bytes)
    // A private payload never enters the replay queue. After a drop the same request without its bytes tells the
    // receiver to refuse delivery. One frame makes the choice atomic.
    if (options?.once) {
      if (!this.idle || message.byteLength > PIECE_BYTES) return this.send(document)
      const number = ++this.#made
      const frame = frameOf(FRAME.lastPiece, number, encodeEnvelope(document))
      this.#unconfirmed.push({ number, frame })
      this.#given = 1
      this.#givenBytes = frame.byteLength
      this.#wire?.send(frameOf(FRAME.lastPiece, number, message))
      return
    }
    for (let offset = 0; offset < message.byteLength; offset += PIECE_BYTES) {
      const end = Math.min(message.byteLength, offset + PIECE_BYTES)
      this.#made += 1
      this.#unconfirmed.push({ number: this.#made, frame: frameOf(end === message.byteLength ? FRAME.lastPiece : FRAME.piece, this.#made, message.subarray(offset, end)) })
    }
    this.#give()
  }

  /** Tells the peer that this side lives. */
  beat(): void { this.#wire?.send(frameOf(FRAME.beat, 0)) }

  /** Takes one frame of the peer.
   *  @throws {MalformedMessage} When it is no frame that `send` makes, or when a piece is missing before it. */
  receive(frame: Uint8Array<ArrayBuffer>): void {
    if (frame.byteLength < HEADER_BYTES) throw new MalformedMessage("A frame is shorter than its header.")
    const view = new DataView(frame.buffer, frame.byteOffset)
    const kind = view.getUint8(0)
    const number = view.getFloat64(1)
    switch (kind) {
      case FRAME.beat: return
      case FRAME.confirm:
        if (!Number.isSafeInteger(number) || number < 0 || number > this.#made) throw new MalformedMessage("The other side confirms a piece that was never sent.")
        this.#confirm(number)
        this.#give()
        return
      case FRAME.piece: case FRAME.lastPiece: this.#take(number, frame.subarray(HEADER_BYTES), kind === FRAME.lastPiece); return
      default: throw new MalformedMessage("A frame has an unknown kind.")
    }
  }

  #take(number: number, payload: Uint8Array, last: boolean): void {
    if (!Number.isSafeInteger(number) || number < 1) throw new MalformedMessage("A piece has a number that no piece has.")
    // The limit of a message counts payload only, so this also bounds how many pieces an unfinished message can hold.
    const { byteLength } = payload
    if (last ? byteLength === 0 || byteLength > PIECE_BYTES : byteLength !== PIECE_BYTES) throw new MalformedMessage("A piece has a length that no piece has.")
    if (number > this.#received + 1) throw new MalformedMessage("A piece is missing.")
    const isNew = number > this.#received
    if (isNew) {
      this.#partBytes += byteLength
      if (this.#partBytes > MAX_MESSAGE_BYTES) throw new MalformedMessage(`A message is over the limit of ${MAX_MESSAGE_BYTES} bytes.`)
      this.#received = number
      this.#parts.push(payload)
    }
    this.#wire?.send(frameOf(FRAME.confirm, this.#received))
    if (!isNew || !last) return
    const message = Uint8Array.from(Buffer.concat(this.#parts))
    this.#parts = []
    this.#partBytes = 0
    const { document, bytes } = decodeEnvelope(message)
    this.#deliver(document, bytes)
  }

  #confirm(received: number): void {
    const kept = this.#unconfirmed.findIndex(({ number }) => number > received)
    const confirmed = this.#unconfirmed.splice(0, kept === -1 ? this.#unconfirmed.length : kept)
    this.#given = Math.max(0, this.#given - confirmed.length)
    this.#givenBytes = Math.max(0, this.#givenBytes - confirmed.reduce((sum, { frame }) => sum + frame.byteLength, 0))
  }

  #give(): void {
    while (this.#wire !== undefined && this.#givenBytes < WINDOW_BYTES) {
      const next = this.#unconfirmed[this.#given]
      if (next === undefined) return
      this.#given += 1
      this.#givenBytes += next.frame.byteLength
      this.#wire.send(next.frame)
    }
  }
}
