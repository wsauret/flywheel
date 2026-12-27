/** The one connection of this computer to a cloud machine (ARCH-TOOLS-094, ARCH-RUNTIME-099).
 *
 *  It opens a socket, opens another one when it drops, and carries the same ordered messages across all of them. It never
 *  concludes that the machine ended: after a silence it asks its caller, who asks the provider. */

import { Redacted } from "effect"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { uniqueId } from "../../../../infra/substrate/facts/unique-id.js"
import { MalformedMessage, type Json } from "../messages/envelope.js"
import { readOpeningAnswer, SPOKEN_VERSIONS, type Opening, type OpeningAnswer } from "../messages/handshake.js"
import { MessageStream } from "../messages/message-stream.js"
import { decodeHostMessage, type HomeMessage, type HostMessage } from "../messages/messages.js"

const log = Log.create({ service: "cloud-machine-connection" })

/** Where a tool host answers. The headers can hold a credential, which goes to the socket and nowhere else. */
interface MachineAddress {
  readonly url: string
  readonly headers: Redacted.Redacted<{ readonly [name: string]: string }>
}

interface MachineSocket {
  send(data: string | Uint8Array<ArrayBuffer>): void
  close(): void
}

interface MachineSocketEvents {
  readonly opened: () => void
  readonly received: (data: string | Uint8Array<ArrayBuffer>) => void
  readonly closed: () => void
}

export type OpenMachineSocket = (address: MachineAddress, events: MachineSocketEvents) => MachineSocket

/** Why this computer cannot reach what it had on the machine. Only `ended` and `restarted` say that its commands are gone.
 *  `ended`: the provider says that the machine ended. `restarted`: a new tool host answers, so the calls and commands of
 *  the earlier one are gone. `other-machine`: the address leads to another machine. `replaced`: a later runtime of this
 *  computer took the machine over. `version`: the two sides share no version. `malformed`: the machine sent what is no
 *  message, and nothing that it sends is trusted any more. */
export type MachineLossCause = "ended" | "restarted" | "other-machine" | "replaced" | "version" | "malformed"

export class MachineLost extends Error {
  readonly reason: MachineLossCause
  constructor(reason: MachineLossCause, detail: string) {
    super(`The connection to the cloud machine is lost: ${detail}.`)
    this.reason = reason
  }
}

interface MachineTimings {
  /** How often the connection looks at the clock. */
  readonly tickMs: number
  /** How long a socket can be silent before another one is opened. */
  readonly reopenMs: number
  /** How long the machine can be silent before the caller is asked whether it lives. A silence this long comes after a
   *  second socket had time to open, so most often the machine ended, and its agent waits for the answer. */
  readonly askMs: number
  /** How long the silence goes on between two questions. */
  readonly askAgainMs: number
  /** How often this side says that it lives. The provider suspends a machine that nothing arrives at, also while its
   *  socket is open and its commands run (PI-CLOUD-016). */
  readonly beatMs: number
  /** The wait before another attempt to open the first socket. A new machine answers from one moment on, and its agent
   *  waits for that moment. */
  readonly firstRetryMs: number
  /** The wait before another attempt to open a later socket, which doubles up to the longest. */
  readonly retryMs: number
  readonly longestRetryMs: number
}

const TIMINGS: MachineTimings = { tickMs: 1_000, reopenMs: 10_000, askMs: 15_000, askAgainMs: 60_000, beatMs: 10_000, firstRetryMs: 100, retryMs: 250, longestRetryMs: 5_000 }

export interface MachineConnectionInput {
  /** The provider's identity of the machine (ARCH-BOUNDARIES-021). */
  readonly machine: string
  /** The identity of this runtime, which no other runtime has. */
  readonly runtime: string
  /** Whether an earlier runtime of this computer reached the machine. A tool host that knows nothing of it is a loss. */
  readonly met: boolean
  /** Gives the address for each socket, with headers that are valid now. */
  readonly address: () => Promise<MachineAddress>
  /** Asks the provider whether the machine lives, after `silentMs` without a word of it. A caller that ends a silent
   *  machine answers after the provider confirmed the end. A rejection says that nobody knows. */
  readonly lives: (silentMs: number) => Promise<boolean>
  /** Takes each message of the tool host in order. An error of `MalformedMessage` that it throws ends the connection. */
  readonly receive: (message: HostMessage, bytes: Uint8Array<ArrayBuffer>) => void
  /** Runs once, when this computer can no longer use the machine or its tool host. */
  readonly lost: (loss: MachineLost) => void
  readonly openSocket?: OpenMachineSocket
  readonly timings?: Partial<MachineTimings>
}

export interface OpenedMachine {
  /** The build of the tool host. */
  readonly build: string
  readonly state: Extract<OpeningAnswer, { kind: "opened" }>["state"]
}

export interface MachineConnection {
  /** Settles when the first socket opened. Rejects with the loss when none can. */
  readonly opened: Promise<OpenedMachine>
  /** Whether a socket is open now. */
  connected(): boolean
  /** What to add to a time of the machine to get the time of this computer. */
  clockOffsetMs(): number
  /** The current host accepts contained, create-only command file requests. */
  supportsCommandFiles(): boolean
  /** Only a new host on its opening socket accepts project credentials. */
  acceptsAccess(): boolean
  /** Sends a message, now or once a socket is open again. */
  send(message: HomeMessage, bytes?: Uint8Array): void
  /** Expects another tool host in place of this one, which is then no loss. Settles once it answered, or rejects as
   *  `asked` does, the request that this one makes way. */
  restarts(asked: Promise<unknown>): Promise<OpenedMachine>
  /** Ends the connection as `malformed`, for a message that only its handling showed to be false. */
  refuse(error: MalformedMessage): void
  /** Lets go of the socket and sends nothing, so that the provider suspends the machine with its commands. Messages wait
   *  here until `wake`. */
  rest(): void
  /** Connects again after `rest`. */
  wake(): void
  close(): void
}

/** Opens a WebSocket with the headers of the address. */
const openWebSocket: OpenMachineSocket = ({ url, headers }, events) => {
  const options: Bun.WebSocketOptions = { headers: { ...Redacted.value(headers) } }
  // Bun's constructor takes these options. The type of the DOM library, which wins here, knows only protocols.
  const socket: WebSocket = Reflect.construct(WebSocket, [url, options])
  socket.binaryType = "arraybuffer"
  // An error is followed by the close, which is the one end that counts, so nothing listens for it.
  socket.addEventListener("open", events.opened)
  socket.addEventListener("message", ({ data }) => { events.received(typeof data === "string" ? data : new Uint8Array(data)) })
  socket.addEventListener("close", events.closed)
  return { send: (data) => { socket.send(data) }, close: () => { socket.close() } }
}

/** One socket from the request for its address on. It is open once the tool host answered the opening. */
interface Attempt {
  socket?: MachineSocket
  open: boolean
}

export function connectMachine(input: MachineConnectionInput): MachineConnection {
  const { machine, runtime, openSocket = openWebSocket } = input
  const timings = { ...TIMINGS, ...input.timings }
  let met = input.met
  let stream = new MessageStream<HomeMessage>(receive)
  /** The attempt whose socket is open or opening. Events of an earlier one count for nothing. */
  let current: Attempt | undefined
  let ended = false
  let offsetMs = 0
  let commandFiles = false
  let access = false
  let retryMs = timings.retryMs
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let asking = false
  let socketSilentMs = 0
  let silentMs = 0
  let nextQuestionMs = timings.askMs
  let droppedAtMs: number | undefined
  let resting = false
  /** No socket opened yet. */
  let isNew = true
  let unsaidMs = 0
  const first = Promise.withResolvers<OpenedMachine>()
  first.promise.catch(() => {})
  let restart: PromiseWithResolvers<OpenedMachine> | undefined

  function receive(document: Json, bytes: Uint8Array<ArrayBuffer>): void { input.receive(decodeHostMessage(document), bytes) }

  const lose = (reason: MachineLossCause, detail: string): void => {
    if (ended) return
    log.info("cloud machine lost", { machine, reason })
    close()
    const loss = new MachineLost(reason, detail)
    first.reject(loss)
    restart?.reject(loss)
    input.lost(loss)
  }

  const heard = (): void => {
    socketSilentMs = 0
    silentMs = 0
    nextQuestionMs = timings.askMs
  }

  const drop = (): void => {
    const { socket, open } = current ?? {}
    current = undefined
    stream.detach()
    if (open) {
      droppedAtMs = Date.now()
      log.info("cloud machine connection dropped", { machine, silentMs: socketSilentMs })
    }
    socket?.close()
    if (ended) return
    clearTimeout(retryTimer)
    retryTimer = setTimeout(() => { void openSoon() }, isNew ? timings.firstRetryMs : retryMs)
    retryMs = Math.min(retryMs * 2, timings.longestRetryMs)
  }

  const opened = (own: Attempt, answer: OpeningAnswer): void => {
    if (answer.kind === "refused") {
      switch (answer.reason) {
        case "version": return lose("version", `it speaks the versions ${answer.speaks.join(", ")} and this build speaks ${SPOKEN_VERSIONS.join(", ")}`)
        case "machine": return lose("other-machine", "its address leads to another machine")
        case "replaced": return lose("replaced", "another runtime of this computer took the machine over")
        case "malformed": return lose("malformed", "it refused the opening of this build")
      }
    }
    if (!SPOKEN_VERSIONS.includes(answer.version)) return lose("version", `it chose the version ${answer.version}, which this build does not speak`)
    const expected = answer.state === "new" ? restart : undefined
    if (expected) stream = new MessageStream<HomeMessage>(receive)
    else if (met && answer.state === "new") return lose("restarted", "its tool host started again, so its earlier calls and commands are gone")
    met = true
    isNew = false
    own.open = true
    offsetMs = Date.now() - answer.nowMs
    commandFiles = answer.commandFiles === true
    // A reconnect may preserve an unused first delivery, never restore a consumed one.
    access = answer.access === true && (answer.state === "new" || access)
    retryMs = timings.retryMs
    if (droppedAtMs !== undefined) log.info("cloud machine connected again", { machine, afterMs: Date.now() - droppedAtMs })
    droppedAtMs = undefined
    const { socket } = own
    if (socket) stream.attach(socket, answer.received)
    const now = { build: answer.build, state: answer.state }
    first.resolve(now)
    expected?.resolve(now)
    if (expected) restart = undefined
  }

  const openSoon = async (): Promise<void> => {
    if (ended || resting || current) return
    const own: Attempt = { open: false }
    current = own
    socketSilentMs = 0
    const mine = (act: () => void) => (): void => {
      if (current !== own) return
      try { act() } catch (error) {
        // Only what the machine sent can end it. A fault of this program must not hide.
        if (!(error instanceof MalformedMessage)) throw error
        lose("malformed", error.message)
      }
    }
    try {
      const address = await input.address()
      if (current !== own) return
      own.socket = openSocket(address, {
        opened: mine(() => {
          const opening: Opening = { kind: "open", versions: SPOKEN_VERSIONS, runtime, machine, entropy: uniqueId(), received: stream.received }
          own.socket?.send(JSON.stringify(opening))
        }),
        received: (data) => {
          mine(() => {
            heard()
            if (typeof data === "string") {
              if (own.open) throw new MalformedMessage("The tool host sent a text after the opening")
              opened(own, readOpeningAnswer(data))
            } else if (own.open) stream.receive(data)
            else throw new MalformedMessage("The tool host sent a frame before the opening")
          })()
        },
        closed: mine(drop),
      })
    } catch (error) {
      if (current !== own) return
      // The first failure of an outage is the news. The attempts after it repeat it.
      if (retryMs === timings.retryMs) log.info("no socket to the cloud machine", { machine, error: errorMessage(error) })
      drop()
    }
  }

  const ask = async (): Promise<void> => {
    asking = true
    log.info("cloud machine silent, asking the provider", { machine, silentMs })
    try {
      if (!await input.lives(silentMs)) lose("ended", "the machine ended")
    } catch (error) {
      log.info("the provider did not say whether the cloud machine lives", { machine, error: errorMessage(error) })
    } finally {
      asking = false
      nextQuestionMs = silentMs + timings.askAgainMs
    }
  }

  let tickAtMs = performance.now()
  const ticker = setInterval(() => {
    const now = performance.now()
    // While this event loop stood still, no frame could arrive, so that time is no silence of the machine.
    const elapsedMs = Math.min(now - tickAtMs, 2 * timings.tickMs)
    tickAtMs = now
    if (resting) return
    socketSilentMs += elapsedMs
    silentMs += elapsedMs
    unsaidMs += elapsedMs
    if (unsaidMs >= timings.beatMs) {
      unsaidMs = 0
      stream.beat()
    }
    if (current && socketSilentMs >= timings.reopenMs) drop()
    if (silentMs >= nextQuestionMs && !asking) void ask()
  }, timings.tickMs)
  ticker.unref()

  function close(): void {
    ended = true
    clearInterval(ticker)
    letGo()
  }

  function letGo(): void {
    clearTimeout(retryTimer)
    const { socket } = current ?? {}
    current = undefined
    stream.detach()
    socket?.close()
  }

  void openSoon()
  return {
    opened: first.promise,
    connected: () => current?.open === true,
    clockOffsetMs: () => offsetMs,
    supportsCommandFiles: () => commandFiles,
    acceptsAccess: () => access && current?.open === true,
    send(message, bytes) {
      if (ended) return
      if (message.kind === "request" && message.request.kind === "access") {
        stream.send(message, access && current?.open ? bytes : undefined, { once: true })
        access = false
      } else stream.send(message, bytes)
    },
    restarts(asked) {
      const own = Promise.withResolvers<OpenedMachine>()
      restart = own
      asked.catch((error: unknown) => {
        if (restart === own) restart = undefined
        own.reject(error)
      })
      return own.promise
    },
    refuse: ({ message }) => { lose("malformed", message) },
    rest() {
      if (ended || resting) return
      resting = true
      letGo()
    },
    wake() {
      if (ended || !resting) return
      resting = false
      tickAtMs = performance.now()
      heard()
      retryMs = timings.retryMs
      void openSoon()
    },
    close,
  }
}
