/** The tool host of a cloud machine: Flywheel's own workspace tools on the machine's disk, for one agent and the children
 *  that share its directory (ARCH-TOOLS-093). It holds no store, no Flywheel login, and no model access. The project's computer
 *  opens every connection. */

import { homedir } from "node:os"
import { Redacted } from "effect"
import { uniqueId, seedUniqueIds } from "../../../../infra/substrate/facts/unique-id.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { parseBashResultDetails } from "../../../agent-runtime/tools/bash/bash.js"
import type { LineRanker } from "../../../agent-runtime/tools/bash/execution/shell-runtime-types.js"
import type { ToolContext } from "../../../agent-runtime/tools/types.js"
import { MalformedMessage, type Json } from "../messages/envelope.js"
import { readOpening, SPOKEN_VERSIONS, type Opening, type OpeningAnswer } from "../messages/handshake.js"
import { MessageStream } from "../messages/message-stream.js"
import { decodeHomeMessage, type HomeMessage, type HostMessage, type Request } from "../messages/messages.js"
import type { WireEvent } from "../messages/values.js"
import { createHostCalls, type AnsweredCommand, type HostCalls } from "./host-calls.js"
import type { hostDirectories } from "./files/host-directories.js"
import { download } from "./download.js"
import { installHostAccess, maskCredentials } from "./files/host-access.js"
import { createHostFiles } from "./files/host-files.js"
import { changedScratch } from "./files/host-scratch.js"
import { createHostSession, type HostSession } from "./host-session.js"
import type { HostWork } from "./files/host-work.js"
import { toWireCommandResult } from "./session-commands.js"
import { createMemorySampler } from "./memory.js"
import { createSuspendedTime, type SuspendedTime } from "./suspended-time.js"
import { toWireResult } from "./wire-result.js"

/** How often a live tail crosses. Only the newest one counts, so an older one never waits in the stream. */
const TAIL_MS = 250
/** How long a command's result waits for the scores of its lines. */
const RANK_MS = 5_000

interface HostSocket {
  send(data: string | Uint8Array<ArrayBuffer>): void
  close(): void
}

/** One socket as its server feeds it. */
export interface HostConnection {
  receive(data: string | Uint8Array<ArrayBuffer>): void
  closed(): void
}

export interface ToolHostDependencies {
  /** The identity of this build, which the project's computer compares with its own. */
  readonly build: string
  readonly spawnOwned: NonNullable<ToolContext["spawnOwned"]>
  readonly directories: typeof hostDirectories
  /** Settles once this machine can start commands. */
  readonly shellReady: () => Promise<void>
  /** The agent's files. */
  readonly work: Pick<HostWork, "ready" | "start" | "capture" | "merge" | "leftovers">
  /** The provider's identity of this machine, once the provider told it. */
  readonly identity?: () => string | undefined
  /** Puts another build in place. The process then ends, and its starter runs that build. */
  readonly replace: (request: Extract<Request, { kind: "replace" }>) => Promise<{ readonly restart: () => void }>
  readonly userHome?: string
  readonly readProc?: (path: string) => string
  readonly suspended?: SuspendedTime
}

/** One runtime of the project's computer, across its sockets. */
interface HomeRuntime {
  readonly name: string
  readonly stream: MessageStream<HostMessage>
  readonly calls: HostCalls
}

/** What a request gets, and what the tool host does once the answer left. */
interface HostAnswer {
  readonly value: Json
  readonly bytes?: Uint8Array
  readonly after?: () => void
}

/** The answer to an opening. One that is not refused continues on its socket with `attach`. */
interface OpeningReply {
  readonly answer: OpeningAnswer
  readonly attach?: () => void
}

export interface ToolHost {
  /** Whether the project's computer opened a connection to this machine. */
  readonly isOpen: boolean
  accept(socket: HostSocket): HostConnection
  /** Tells the connected side that this one lives. */
  beat(): void
  /** Samples memory while a machine is in use, also across socket changes. */
  sampleMemory(): void
}

export function createToolHost({ build, userHome = homedir(), spawnOwned, directories, shellReady, work, identity = () => undefined, replace, readProc, suspended = createSuspendedTime() }: ToolHostDependencies): ToolHost {
  let machine: string | undefined
  let home: HomeRuntime | undefined
  let socket: HostSocket | undefined
  /** Whether the files of the agent were brought here, after which nothing replaces this build. */
  let placed: string | undefined
  let access: ReturnType<typeof installHostAccess> | undefined
  const mask = (text: string) => maskCredentials(text, access?.values)
  /** Whether a call ran, after which nothing replaces the files. */
  let used = false
  const replacedRuntimes = new Set<string>()
  const sessions = new Map<string, HostSession>()
  const files = createHostFiles()
  /** What the project's computer does not hold durably yet, by number (ARCH-TOOLS-095). */
  const outbox = new Map<number, WireEvent>()
  let events = 0
  const ranking = new Map<string, (scores: readonly number[] | undefined) => void>()
  const tails = new Map<string, Extract<HostMessage, { kind: "tail" }>>()
  let tailTimer: ReturnType<typeof setTimeout> | undefined

  const sample = createMemorySampler(readProc)
  const sampleMemory = (newRuntime = false): void => {
    if (!home) return
    const memory = sample(newRuntime)
    if (memory) home.stream.send({ kind: "memory", memory })
  }

  const post = (event: WireEvent): void => {
    if (event.kind === "settled") sampleMemory()
    events += 1
    outbox.set(events, event)
    if (home) home.stream.send({ kind: "event", number: events, event })
  }

  const sendTails = (): void => {
    tailTimer = undefined
    // Without a connection nothing can go. The next one sends what waits.
    if (!home || !socket || tails.size === 0) return
    if (home.stream.idle) {
      for (const tail of tails.values()) home.stream.send(tail)
      tails.clear()
    } else tailTimer = setTimeout(sendTails, TAIL_MS)
  }

  const rankLines = (sessionId: string): LineRanker => async ({ command, summary, lines }) => {
    if (!home) return undefined
    const id = uniqueId()
    const scored = Promise.withResolvers<readonly number[] | undefined>()
    ranking.set(id, scored.resolve)
    const timer = setTimeout(() => { scored.resolve(undefined) }, RANK_MS)
    home.stream.send({ kind: "rank", id, sessionId, command, ...(summary === undefined ? {} : { summary }), lines: lines.map(mask) })
    try { return await scored.promise } finally {
      clearTimeout(timer)
      ranking.delete(id)
    }
  }

  const sessionOf = (sessionId: string): HostSession => {
    const known = sessions.get(sessionId) ?? createHostSession({
      sessionId, suspended, post, mask, rankLines: rankLines(sessionId),
      spawnOwned: (command, options) => access?.environment
        ? spawnOwned(command, { ...options, env: { ...(options?.env ?? process.env), ...Redacted.value(access.environment) } })
        : spawnOwned(command, options),
      tail: (toolUseId, text, { parentToolUseId, modelRequestId } = {}) => {
        tails.set(`${sessionId}\0${toolUseId}`, { kind: "tail", sessionId, toolUseId, text, ...(parentToolUseId === undefined ? {} : { parentToolUseId }), ...(modelRequestId === undefined ? {} : { modelRequestId }) })
        tailTimer ??= setTimeout(sendTails, TAIL_MS)
      },
    })
    sessions.set(sessionId, known)
    return known
  }

  const holderOf = (processId: string): HostSession => {
    for (const session of sessions.values()) if (session.commands.registry.processCommand(processId)) return session
    throw new Error(`The cloud machine knows no process ${processId}.`)
  }

  const answerTo = async (calls: HostCalls, id: string, request: Request, bytes: Uint8Array<ArrayBuffer>): Promise<HostAnswer> => {
    // An agent never sees the files of the image instead of its own.
    if (request.kind !== "start" && request.kind !== "replace") await work.ready()
    switch (request.kind) {
      case "start": {
        if (used) throw new Error("The files of an agent that works here are not replaced.")
        placed = request.files.workTree
        const { files: wanted, objects } = request
        return { value: await work.start(wanted, objects ? download(objects, "The files of the project") : bytes.byteLength > 0 ? bytes : undefined) }
      }
      case "access": {
        if (!placed || used) return { value: { installed: false } }
        // No later start can run setup with these files, even after a crash of the project runtime.
        used = true
        access = installHostAccess(bytes, userHome, placed)
        return { value: { installed: access.installed } }
      }
      case "capture": {
        const captured = await work.capture(request)
        return { value: captured.answer, ...(captured.bytes ? { bytes: captured.bytes } : {}) }
      }
      case "merge": return { value: await work.merge(request, bytes) }
      case "leftovers": return { value: { items: await work.leftovers() } }
      case "scratch": {
        const { answer, bytes: data } = await changedScratch(request, files.isAsSent)
        return { value: answer, bytes: data }
      }
      case "prepare": return { value: await calls.prepare(id, request) }
      case "policy": return { value: await calls.policy(id, request) }
      case "execute": {
        used = true
        try {
          const { result, bytes: data } = await calls.execute(id, request, bytes)
          return { value: result, ...(data ? { bytes: data } : {}) }
        } finally { sampleMemory() }
      }
      case "pull": {
        const { result, bytes: data } = await calls.pull(request.of)
        return { value: result, ...(data ? { bytes: data } : {}) }
      }
      case "stop": holderOf(request.processId).commands.stop(request.processId, request.source); return { value: {} }
      case "output": {
        const { processId, limit, offset, query } = request
        return { value: { text: await holderOf(processId).commands.output(processId, { limit, ...(offset === undefined ? {} : { offset }), ...(query === undefined ? {} : { query }) }) } }
      }
      case "outputAt": {
        const atMs = await holderOf(request.processId).commands.outputAt(request.processId)
        return { value: atMs === undefined ? {} : { atMs } }
      }
      case "put": return { value: await files.put(request, bytes) }
      case "read": {
        const read = await files.read(request)
        return { value: read.answer, ...(read.bytes ? { bytes: read.bytes } : {}) }
      }
      case "directory": return { value: await directories.directory(request) }
      case "canonicalPath": return { value: await directories.canonicalPath(request) }
      case "endSession": {
        const session = sessions.get(request.sessionId)
        await session?.end()
        sessions.delete(request.sessionId)
        return { value: {} }
      }
      case "replace": {
        if (placed || used) throw new Error("A tool host that holds the files of an agent is not replaced, because its commands would end.")
        const { restart } = await replace(request)
        return { value: {}, after: restart }
      }
    }
  }

  const receive = (runtime: Pick<HomeRuntime, "stream" | "calls">, message: HomeMessage, bytes: Uint8Array<ArrayBuffer>): void => {
    const { stream, calls } = runtime
    switch (message.kind) {
      case "request": {
        const { id, request } = message
        void answerTo(calls, id, request, bytes).then(({ value, bytes: data, after }) => {
          stream.send({ kind: "answer", id, value }, data)
          after?.()
        }).catch((error: unknown) => { stream.send({ kind: "failure", id, error: mask(errorMessage(error)) }) })
        return
      }
      case "abort": calls.abort(message.of); return
      case "cancel": calls.cancel(message.of, message.reason); return
      case "taken": calls.taken(message.call); return
      case "release": sessionOf(message.sessionId).release(message.toolUseId, message.reason); return
      case "confirm": outbox.delete(message.event); return
      case "ranked": ranking.get(message.id)?.(message.scores); return
    }
  }

  /** The end of a command as a notice tells it, for a call whose runtime went away with its answer. */
  const postAnswered = ({ call: { input, context }, result, startedAtMs }: AnsweredCommand): void => {
    const { exitCode = 1 } = parseBashResultDetails(result.details ?? {})
    const { sessionId, toolUseId = "", parentToolUseId, modelRequestId, scratchDir = "" } = context
    const id = `bash-call-${toolUseId}`
    const text = typeof result.content === "string" ? result.content : ""
    post({
      kind: "settled", unanswered: true,
      command: {
        sessionId, logPath: result.retainedFullContent?.path ?? scratchDir, startedAtMs, heldMs: 0,
        meta: {
          id, type: "background_command", description: typeof input["command"] === "string" ? input["command"] : "", toolUseId, notificationKey: `command:${id}`,
          ...(typeof input["summary"] === "string" ? { summary: input["summary"] } : {}),
          ...(parentToolUseId === undefined ? {} : { parentToolUseId }), ...(modelRequestId === undefined ? {} : { modelRequestId }),
        },
      },
      result: toWireCommandResult({
        status: exitCode === 0 ? "completed" : "failed", exit: { code: exitCode },
        content: `The command of tool call ${toolUseId} ended while Flywheel restarted, before its result was recorded. Its result was:\n${text}`,
        ...(result.executionOutputTail === undefined ? {} : { executionOutputTail: result.executionOutputTail }),
      }),
      ...(parentToolUseId === undefined ? {} : { callResult: toWireResult(result).result }),
    })
  }

  /** Gives a new runtime what an earlier one left: its held commands as managed work, every running command, and every
   *  event that nobody confirmed. The new runtime waits for `synced` before its agent goes on. */
  const takeOver = async (earlier: HomeRuntime | undefined, runtime: HomeRuntime): Promise<void> => {
    const kept = [...outbox]
    for (const [number, event] of kept) runtime.stream.send({ kind: "event", number, event })
    if (earlier) {
      earlier.calls.abandon()
      // A runtime that crashed before its own takeover ended leaves the calls of the one before it, so the sessions know
      // which calls still run, and not the earlier runtime.
      await Promise.all([...sessions.values()].map((session) => session.releaseAll()))
      const announced = new Set([...outbox.values()].flatMap((event) => event.kind === "tracked" ? [event.command.meta.id] : []))
      for (const session of sessions.values()) session.commands.announce(announced)
      for (const command of earlier.calls.takeAnswered()) postAnswered(command)
    }
    runtime.stream.send({ kind: "synced" })
  }

  const runtimeOf = (name: string): HomeRuntime => {
    const stream = new MessageStream<HostMessage>((document, bytes) => { receive(runtime, decodeHomeMessage(document), bytes) })
    const runtime = { name, stream, calls: createHostCalls({ session: sessionOf, shellReady, mask, send: (message, bytes) => { stream.send(message, bytes) } }) }
    return runtime
  }

  const open = (from: HostSocket, text: string): OpeningReply => {
    const opening: Opening | Extract<OpeningAnswer, { kind: "refused" }> = readOpening(text)
    if (opening.kind === "refused") return { answer: opening }
    const own = machine ?? identity()
    if (own !== undefined && own !== opening.machine) return { answer: { kind: "refused", reason: "machine", speaks: SPOKEN_VERSIONS } }
    if (replacedRuntimes.has(opening.runtime)) return { answer: { kind: "refused", reason: "replaced", speaks: SPOKEN_VERSIONS } }
    const isNew = machine === undefined
    if (isNew) {
      machine = opening.machine
      seedUniqueIds(opening.entropy)
    }
    const earlier = home
    const runtime = earlier?.name === opening.runtime ? earlier : runtimeOf(opening.runtime)
    const version = SPOKEN_VERSIONS.find((spoken) => opening.versions.includes(spoken)) ?? 0
    const answer = { kind: "opened" as const, version, state: isNew ? "new" as const : "kept" as const, build, commandFiles: true as const, access: true as const, received: runtime.stream.received, nowMs: Date.now() }
    return { answer, attach: () => {
      const before = socket
      socket = from
      if (before && before !== from) before.close()
      home = runtime
      // A runtime that this tool host meets first can still count the messages of an earlier one. The answer said `new`.
      runtime.stream.attach(from, runtime === earlier ? opening.received : 0)
      if (tails.size > 0) tailTimer ??= setTimeout(sendTails, TAIL_MS)
      if (runtime === earlier) return
      if (earlier) {
        replacedRuntimes.add(earlier.name)
        earlier.stream.detach()
      }
      sampleMemory(true)
      void takeOver(earlier, runtime)
    } }
  }

  return {
    sampleMemory,
    get isOpen() { return machine !== undefined },
    beat() { if (socket) home?.stream.beat() },
    accept(from) {
      let opened = false
      return {
        receive(data) {
          try {
            if (typeof data === "string") {
              if (opened) throw new MalformedMessage("A connection opens once.")
              opened = true
              const { answer, attach } = open(from, data)
              from.send(JSON.stringify(answer))
              if (attach) attach()
              else from.close()
            } else if (socket === from) home?.stream.receive(data)
          } catch (error) {
            // Only what the other side sent can end its socket. A fault of this program must not hide.
            if (!(error instanceof MalformedMessage)) throw error
            from.close()
          }
        },
        closed() {
          if (socket !== from) return
          socket = undefined
          home?.stream.detach()
        },
      }
    },
  }
}
