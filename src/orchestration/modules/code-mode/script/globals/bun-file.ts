import { fileURLToPath } from "node:url"
import { Effect, Schema } from "effect"
import { Host } from "psychoscript/effect"
import type { Json } from "psychoscript/effect"
import { isRecord, type UnknownRecord } from "../../../../../infra/guards/record.js"
import type { FileStat } from "../../../../agent-runtime/tools/read/read-file.js"
import { ask, type CallAnswer, type CallRequest, type RunContext } from "./run-context.js"

// `Bun.file` and `Bun.write` over the script forms of the read and write tools. Adapted from opencode
// `packages/core/src/codemode/bun.ts` at 29036a10c1ef18dee729fa3b8f4ff54dedc5908e (MIT, THIRD-PARTY-NOTICES.md): the
// shape of a BunFile, the checks of paths, options and data, and the decoding. Each effect is a nested call.

const Stat = Schema.Struct({ size: Schema.Number, mtimeMs: Schema.Number, type: Schema.Literals(["file", "directory", "other"]) })
const decodeStat: (value: CallAnswer["value"]) => FileStat | null = Schema.decodeUnknownSync(Schema.NullOr(Stat))

/** What a BunFile names. The slices apply one after the other, because the size of the file is not known here. */
const FileHandle = Schema.Struct({ name: Schema.String, type: Schema.String, slices: Schema.optionalKey(Schema.Array(Schema.Array(Schema.Number))) })
type Handle = typeof FileHandle.Type

/** A value of `Bun.file` that a saved variable or a suspended script holds. */
const Saved = Schema.Union([Schema.Struct({ file: FileHandle }), Schema.Struct({ stat: Stat })])
const decodeSaved = Schema.decodeUnknownSync(Saved)
const encodeSaved = Schema.decodeUnknownSync(Schema.Union([Stat, FileHandle]))

/** An option of the type `any` is for the caller to check. */
type OptionType = "string" | "boolean" | "any"

/** Reads the options of a call, where none, undefined and null are the same, as in Bun. Throws for an option that this
 *  API does not have or that has another type, because ignoring it would give a wrong result. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the options that model-written Code Mode code passes
export function readOptions(api: string, options: unknown, supported: { readonly [option: string]: OptionType } = {}): UnknownRecord {
  if (options === undefined || options === null) return {}
  if (!isRecord(options)) throw new TypeError(`${api} expects its options as an object.`)
  const names = Object.keys(supported)
  for (const [name, value] of Object.entries(options)) {
    const type = Object.hasOwn(supported, name) ? supported[name] : undefined
    if (type === undefined) throw new TypeError(`${api} does not support the "${name}" option in Code Mode. ${names.length === 0 ? "It takes no options" : `Supported options: ${names.join(", ")}`}.`)
    if (type !== "any" && value !== undefined && typeof value !== type) throw new TypeError(`${api} expects its "${name}" option to be a ${type}.`)
  }
  return options
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the path that model-written Code Mode code passes
const pathOf = (value: unknown): string | undefined =>
  value instanceof URL ? fileURLToPath(value) : typeof value !== "string" ? undefined : value.startsWith("file:") ? fileURLToPath(value) : value

/** The BunFile that the program passed. It arrives as its data, with a marker in place of each function. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the argument that model-written Code Mode code passes
export const handleOf = (value: unknown): Handle | undefined =>
  isRecord(value) && value["bytes"] === Host.functionMarker && Schema.is(FileHandle)(value) ? value : undefined

const WRITE = "Bun.write"
const writeCall = (input: CallRequest["input"], data?: CallRequest["data"]): CallRequest => ({ name: WRITE, scriptFunction: true, input, ...(data ? { data } : {}) })

type ReadKind = "bytes" | "stat" | "exists"
const readCall = ({ name, slices }: Handle, kind: ReadKind): CallRequest => ({ name: "Bun.file", scriptFunction: true, input: { path: name, kind, ...(slices ? { slices } : {}) } })

function bytesOf({ data }: CallAnswer): Uint8Array<ArrayBuffer> {
  if (data === undefined) throw new Error("The file read came without its bytes.")
  return data.bytes
}

/** The bytes of the file, which it reads now. */
export const fileBytes = (run: RunContext, key: string, file: Handle) => Effect.map(ask(run, key, readCall(file, "bytes")), bytesOf)

/** UTF-8 without a leading byte order mark, as in Bun. */
const textOf = (answer: CallAnswer): string => new TextDecoder().decode(bytesOf(answer))

const statValue = ({ size, mtimeMs, type }: FileStat) => ({
  size, mtimeMs, mtime: new Date(mtimeMs), type,
  isFile: () => type === "file",
  isDirectory: () => type === "directory",
  // The read follows a link.
  isSymbolicLink: () => false,
})

/** One bound of a slice as a whole number that JSON can hold. */
const bound = (value: number): number => Math.trunc(Math.min(Math.max(value, Number.MIN_SAFE_INTEGER), Number.MAX_SAFE_INTEGER)) || 0

/** As for `Blob.slice`, a string in any position is the new type. */
function sliceOf(handle: Handle, args: readonly (number | string | undefined)[]): Handle {
  const [start, end] = args.map((value) => typeof value === "number" ? bound(value) : undefined)
  return {
    ...handle,
    type: args.find((value) => typeof value === "string") ?? handle.type,
    slices: [...handle.slices ?? [], end === undefined ? [start ?? 0] : [start ?? 0, end]],
  }
}

/** Creating one makes no call. Its functions are not durable, because the interpreter finds the function of a suspended
 *  call only by a path from a global. A script that waits for one keeps its Worker. */
function fileValue(run: RunContext, handle: Handle) {
  const read = <Result>(kind: ReadKind, result: (answer: CallAnswer) => Result) => Host.fn((_args, { key }) =>
    Effect.flatMap(ask(run, key, readCall(handle, kind)), (answer) => Effect.try({ try: () => result(answer), catch: (error) => error })), { type: "async" })
  const remove = Host.fn((_args, { key }) => {
    if (handle.slices) throw new TypeError("Bun.file().delete cannot delete a part of a file.")
    return Effect.asVoid(ask(run, key, writeCall({ path: handle.name, delete: true })))
  }, { type: "async" })
  return {
    ...handle,
    text: read("bytes", textOf),
    // The program catches the SyntaxError of JSON.parse, as it would from Bun.
    json: read("bytes", (answer): Json => JSON.parse(textOf(answer))),
    bytes: read("bytes", bytesOf),
    arrayBuffer: read("bytes", (answer) => bytesOf(answer).buffer),
    // As in Bun, only a file exists: a directory does not.
    exists: read("exists", ({ value }) => decodeStat(value)?.type === "file"),
    stat: read("stat", ({ value }) => statValue(Schema.decodeUnknownSync(Stat)(value))),
    slice: (...args: (number | string | undefined)[]): object => fileValue(run, sliceOf(handle, args)),
    write: Host.fn(([data, options], { key }) => Effect.flatMap(startWrite(run, key, handle, data, options), (bytes) => finishWrite(run, key, bytes)), { type: "async" }),
    delete: remove,
    unlink: remove,
    // A missing file has the size 0. A listing of the properties would read an enumerable one.
    size: Host.getter(({ key }) => Effect.map(ask(run, key, readCall(handle, "exists")), ({ value }) => decodeStat(value)?.size ?? 0), { enumerable: false }),
  }
}

/** The bytes of binary data, as a copy that can move to the host, or undefined for other data. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the data that model-written Code Mode code passes
const binaryOf = (data: unknown): Uint8Array<ArrayBuffer> | undefined =>
  data instanceof ArrayBuffer ? new Uint8Array(data.slice()) : ArrayBuffer.isView(data) ? new Uint8Array(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)) : undefined

/** Starts one write, and gives the bytes of its data. The content crosses beside the recorded input. A string is written
 *  by the rules of the write tool for text, such as the one for line endings. Anything else is exact bytes. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the data and options that model-written Code Mode code passes
const startWrite = Effect.fnUntraced(function* (run: RunContext, key: string, { name: path, slices }: Pick<Handle, "name" | "slices">, data: unknown, options: unknown) {
  readOptions(WRITE, options)
  if (slices) throw new TypeError("Bun.write cannot write to a part of a file.")
  const send = (bytes: Uint8Array<ArrayBuffer>, kind: { readonly text?: true }) => {
    const { byteLength } = bytes
    run.calls.start({ ...writeCall({ path, bytes: byteLength, ...kind }, { bytes }), key, line: run.loggedLines() })
    return byteLength
  }
  // Like Bun, a number or a boolean is written as its text.
  if (typeof data === "string" || typeof data === "number" || typeof data === "boolean") return send(new TextEncoder().encode(String(data)), { text: true })
  const source = handleOf(data)
  const bytes = source ? yield* fileBytes(run, `${key}:source`, source) : binaryOf(data)
  if (bytes === undefined) throw new TypeError("Bun.write expects a string, a Uint8Array, an ArrayBuffer or a BunFile as the data to write.")
  return send(bytes, {})
}, Effect.catchDefect((error) => Effect.fail(error)))

/** Waits for a started write, and gives the bytes of its data. */
const finishWrite = (run: RunContext, key: string, bytes: number) => Effect.as(run.calls.wait(key, WRITE), bytes)

/** `Bun.file(path)`: a file that a program reads and writes through its functions. */
export const bunFile = (run: RunContext) => Host.fn(([path, options]) => {
  readOptions("Bun.file", options, { type: "string" })
  const name = pathOf(path)
  if (name === undefined) throw new TypeError("Bun.file expects a path or a file: URL.")
  // Bun derives the type from the name and touches no file for it.
  return fileValue(run, { name, type: Bun.file(name, options).type })
}, {
  // The interpreter saves everything that came from this function with it: files, their slices, and file details.
  snapshot: {
    encode: (value): typeof Saved.Type => {
      const saved = encodeSaved(value)
      return "mtimeMs" in saved ? { stat: saved } : { file: saved }
    },
    decode: (data) => {
      const saved = decodeSaved(data)
      return "stat" in saved ? statValue(saved.stat) : fileValue(run, saved.file)
    },
  },
})

/** `Bun.write(path or file, data)`. */
export const bunWrite = (run: RunContext) => Host.durableFn({
  start: ([to, data, options], { key }) => Effect.suspend(() => {
    const file = handleOf(to)
    const name = file?.name ?? pathOf(to)
    if (name === undefined) return Effect.fail(new TypeError("Bun.write expects a path or a BunFile to write to."))
    return startWrite(run, key, file ?? { name }, data, options)
  }),
  wait: (started, { key }) => finishWrite(run, key, started),
  // The host's nested batch owns the call and ends it with the script.
  cancel: () => Effect.void,
})
