import { Option, Redacted, Schema } from "effect"

import { runtimeDispatchResultSchema } from "../../../../../protocol/rpc/runtime-dispatch-result-schemas.js"
import { FrontendMutationSchema, RuntimeEventFrameSchema, runtimeQueryResultSchema, RuntimeQuerySchema } from "../../../../../protocol/rpc/runtime-protocol-schemas.js"
import type { AttachedRuntimeClient, FrontendEvent, FrontendMutation, MutationResult, RuntimeQuery, RuntimeQueryResult } from "../../../../../protocol/runtime/app-service-types.js"
import { RUNTIME_PROTOCOL_VERSION } from "../../../../../protocol/runtime-liveness.js"
import type { MachineSetupHost } from "../../../../module-contract/cli-contribution.js"
import type { AdoptedProfile } from "./settings-adoption.js"

/** The account of a machine that setup reached over SSH, before any project
 *  exists there (PI-REMOTE-037). The machine's Flywheel serves it from one
 *  command, and each side writes one JSON object on each line: this computer
 *  its requests to the command's input, which alone carries secrets, and the
 *  machine its answers and auth patches to the command's output. */

const COMMAND = '"$HOME/.local/bin/flywheel" remote machines setup --serve-account'

const SentProfileSchema = Schema.Struct({
  id: Schema.String,
  displayName: Schema.String,
  /** The ids of profiles that this computer moved to this one, and that the copied chats still name. */
  retired: Schema.Array(Schema.String),
})
/** An auth profile as this computer and its chats name it. */
export type SentAccountProfile = typeof SentProfileSchema.Type

const RequestSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("query"), id: Schema.Int, query: RuntimeQuerySchema }),
  Schema.Struct({ kind: Schema.Literal("dispatch"), id: Schema.Int, mutation: FrontendMutationSchema }),
  Schema.Struct({ kind: Schema.Literal("settings"), id: Schema.Int, toml: Schema.RedactedFromValue(Schema.String), profile: Schema.optionalKey(Schema.Struct({ from: Schema.String, to: Schema.String })) }),
  Schema.Struct({ kind: Schema.Literal("profile"), id: Schema.Int, profile: SentProfileSchema }),
  Schema.Struct({ kind: Schema.Literal("exists"), id: Schema.Int, paths: Schema.Array(Schema.String) }),
])
export type MachineAccountRequest = typeof RequestSchema.Type
type RequestBody = MachineAccountRequest extends infer Request ? Request extends MachineAccountRequest ? Omit<Request, "id"> : never : never

const MessageSchema = Schema.Union([
  /** The first line of the machine. `version` is the runtime protocol that the requests and answers speak. */
  Schema.Struct({ kind: Schema.Literal("ready"), protocol: Schema.Literal("flywheel-machine-account"), version: Schema.Int, home: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("result"), id: Schema.Int, result: Schema.Unknown }),
  Schema.Struct({ kind: Schema.Literal("error"), id: Schema.Int, message: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("event"), event: RuntimeEventFrameSchema }),
])
export type MachineAccountMessage = typeof MessageSchema.Type

const RequestLine = Schema.fromJsonString(RequestSchema)
const MessageLine = Schema.fromJsonString(MessageSchema)

/** Undefined for a line that is no request. The line can hold a key, so nothing says what was wrong with it. */
export function decodeRequest(line: string): MachineAccountRequest | undefined {
  return Option.getOrUndefined(Schema.decodeUnknownOption(RequestLine)(line))
}

export function encodeMessage(message: MachineAccountMessage): string {
  return Schema.encodeSync(MessageLine)(message)
}

export interface MachineAccount {
  /** The account home on the machine, absolute. */
  readonly home: string
  /** The calls that a profile send makes of a runtime. */
  readonly runtime: Pick<AttachedRuntimeClient, "query" | "dispatch" | "subscribe">
  /** Makes every id of `profile` resolve on the machine, as
   *  `AuthProfileManager.adopt` does, and answers its id there. */
  adoptProfile(profile: SentAccountProfile): Promise<string>
  /** Merges what `portableSettings` made of this computer's flywheel.toml
   *  into the machine's, and answers how many settings the machine took. The
   *  settings of `profile` go to the id that it has there. */
  adoptSettings(toml: Redacted.Redacted<string>, profile?: AdoptedProfile): Promise<number>
  /** Whether each path exists on the machine. Absolute paths. */
  exists(paths: readonly string[]): Promise<readonly boolean[]>
  /** Ends the requests, waits for the machine to end its logins, and ends SSH. Never rejects. */
  close(): Promise<void>
}

/** Starts the machine's account command through `host`. Rejects when SSH ends
 *  before the machine answers, with the refusal of an SSH question when that
 *  ended it, and so does every request that waits when SSH ends later. */
export async function openMachineAccount(host: MachineSetupHost): Promise<MachineAccount> {
  const pending = new Map<number, PromiseWithResolvers<unknown>>()
  const listeners = new Set<(event: FrontendEvent) => void>()
  const ready = Promise.withResolvers<Extract<MachineAccountMessage, { readonly kind: "ready" }>>()
  let ended: { readonly cause: unknown } | undefined
  let nextId = 1

  const receive = (line: string): void => {
    // A line of another writer, such as a login message, is not of the protocol.
    const message = Option.getOrUndefined(Schema.decodeUnknownOption(MessageLine)(line))
    if (message === undefined) return
    switch (message.kind) {
      case "ready": ready.resolve(message); return
      case "event":
        if (message.event.type === "patch") for (const listener of listeners) listener(message.event)
        return
      case "result": case "error": {
        const call = pending.get(message.id)
        pending.delete(message.id)
        if (message.kind === "result") call?.resolve(message.result)
        else call?.reject(new Error(message.message))
      }
    }
  }

  let requests: ReadableStreamDefaultController<Redacted.Redacted<Uint8Array>> | undefined
  const input = new ReadableStream<Redacted.Redacted<Uint8Array>>({ start(controller) { requests = controller } })
  const run = await host.start(COMMAND, { output: receive, say: () => {} }, input)
  const end = (cause: unknown): void => {
    ended = { cause }
    ready.reject(cause)
    for (const call of pending.values()) call.reject(cause)
    pending.clear()
  }
  const exited = run.exited.then(
    (status) => { end(new Error(`The SSH connection to the machine ended${status === null ? "" : ` with status ${status}`}.`)) },
    end,
  )

  const request = async <Answer>(body: RequestBody, schema: Schema.Codec<Answer>): Promise<Answer> => {
    if (ended !== undefined) throw ended.cause
    const id = nextId
    nextId += 1
    const line = Schema.encodeUnknownOption(RequestLine)({ ...body, id })
    // The encoder's own error can quote a key.
    if (Option.isNone(line)) throw new Error("This computer could not send the request to the machine.")
    const answer = Promise.withResolvers<unknown>()
    pending.set(id, answer)
    requests?.enqueue(Redacted.make(new TextEncoder().encode(`${line.value}\n`)))
    const decoded = Schema.decodeUnknownOption(schema)(await answer.promise)
    if (Option.isNone(decoded)) throw new Error("The machine sent an answer that this computer cannot read.")
    return decoded.value
  }

  function query<Q extends RuntimeQuery>(asked: Q): Promise<RuntimeQueryResult<Q>>
  function query(asked: RuntimeQuery) {
    return request({ kind: "query", query: asked }, runtimeQueryResultSchema(asked.type))
  }
  function dispatch<C extends FrontendMutation>(mutation: C): Promise<MutationResult<C>>
  function dispatch(mutation: FrontendMutation) {
    return request({ kind: "dispatch", mutation }, runtimeDispatchResultSchema(mutation.type))
  }

  const close = async (): Promise<void> => {
    if (ended === undefined) requests?.close()
    await exited
    await run.end()
  }

  let home: string
  try {
    const first = await ready.promise
    if (first.version !== RUNTIME_PROTOCOL_VERSION) throw new Error("The machine runs another release of Flywheel than this computer. Update the older one, then run setup again.")
    home = first.home
  } catch (cause) {
    await close()
    throw cause
  }
  return {
    home,
    runtime: {
      query,
      dispatch,
      subscribe(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    adoptProfile: (profile) => request({ kind: "profile", profile }, Schema.String),
    adoptSettings: (toml, profile) => request({ kind: "settings", toml, ...(profile === undefined ? {} : { profile }) }, Schema.Int),
    exists: (paths) => request({ kind: "exists", paths }, Schema.Array(Schema.Boolean)),
    close,
  }
}
