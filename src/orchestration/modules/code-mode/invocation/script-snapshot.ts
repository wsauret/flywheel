// The layout constants, `parse` and `decodeText` are copied from opencode packages/core/src/codemode/snapshot-file.ts:10-27
// and 145-165 at 29036a10c1ef18dee729fa3b8f4ff54dedc5908e (MIT, THIRD-PARTY-NOTICES.md). The exact slices are in the tests.
// Edits: the magic word and its comment, no size, directory, retention or name constants, because the limits and the
// session own them, this module's own result type, and a copy of the state, whose buffer moves to a Worker.
import { stat } from "node:fs/promises"
import { dirname } from "node:path"
import { Option, Schema } from "effect"
import { writePartsAtomic } from "../../../../infra/platform/files/atomic-write.js"
import { ensurePrivateRootDirectoryAsync, PRIVATE_FILE_MODE } from "../../../../infra/platform/files/private-path.js"
import { runInTaskSlices } from "../../../../infra/process/task-scheduling.js"
import { ToolStateSnapshotSchema } from "../../../../infra/substrate/session-content-schema.js"
import { FileReadsSchema } from "../../../agent-runtime/tools/files/file-read-ledger.js"
import { dataHoldsSecretWork, jsonHoldsSecretWork } from "../script/secret-check.js"
import { LaunchToolSchema } from "../descriptors.js"
import { CallReplySchema } from "./invocation-protocol.js"

/** Marks a file as a saved script, so a foreign file is refused before its header is decoded. */
export const MAGIC = "FLYWHEEL_CODE_MODE_SNAPSHOT"
export const VERSION = 1

const encoder = new TextEncoder()
const MAGIC_BYTES = encoder.encode(MAGIC)
const VERSION_OFFSET = MAGIC_BYTES.length
const LENGTH_OFFSET = VERSION_OFFSET + 1
const HEADER_OFFSET = LENGTH_OFFSET + 4
const decoder = new TextDecoder("utf-8", { fatal: true })

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Text = Schema.Array(Schema.String)

/** What the script wrote so far, as its log mirror holds it. */
const OutputStateSchema = Schema.Struct({
  lines: Text,
  dropped: Schema.optionalKey(Schema.String),
  droppedTail: Schema.optionalKey(Schema.String),
  texts: Text,
  droppedTexts: Schema.optionalKey(Schema.String),
  nestedRows: Schema.Array(Schema.Struct({ consolePosition: Count, text: Schema.String })),
  omittedNestedRows: Count,
})
export type OutputState = typeof OutputStateSchema.Type

const ExecuteCallSchema = Schema.Struct({
  tool: Schema.String, input: Schema.String, status: Schema.Literals(["running", "completed", "moved", "error", "interrupted"]),
})

/** What becomes of a call that was open when a planned replacement stopped its script. The host decides it, never the
 *  interpreter:
 *  - `answered`: the call ended, and the script did not take the answer yet.
 *  - `command`: a shell command that crosses by itself. Its real end answers the call.
 *  - `child`: a child session that goes on by itself. The call waits for it again under its id.
 *  - `start`: the call had no effect yet, and starts now.
 *  - `repeat`: the call only reads and the stop cut it, so it runs again.
 *  - `cut`: the stop cut the call and its effect is unknown, so it rejects. */
const CallStateSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literals(["start", "repeat", "cut"]) }),
  /** The answer, whose data beside it is a part of the file after the engine state, in call order. Its headers are here. */
  Schema.Struct({ kind: Schema.Literal("answered"), reply: CallReplySchema, data: Schema.optionalKey(Schema.Struct({ bytes: Count, headers: Schema.optionalKey(Schema.Array(Schema.Tuple([Schema.String, Schema.String]))) })) }),
  Schema.Struct({ kind: Schema.Literal("command"), processId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("child"), sessionId: Schema.String, toolUseId: Schema.String }),
])
export type CallState = typeof CallStateSchema.Type

/** One call that the engine state waits for, by the engine's own key. */
const WaitingCallSchema = Schema.Struct({
  key: Schema.String,
  /** The place of the call in `calls`. */
  index: Count,
  name: Schema.String,
  input: Schema.Unknown,
  scriptFunction: Schema.optionalKey(Schema.Literal(true)),
  /** The call sent data beside its input, which was empty. */
  emptyData: Schema.optionalKey(Schema.Literal(true)),
  state: CallStateSchema,
})
export type WaitingCall = typeof WaitingCallSchema.Type

const Image = Schema.Struct({ type: Schema.Literal("image"), mediaType: Schema.String, data: Schema.String })

/** Everything of a saved script beside its engine state. */
const SnapshotHeaderSchema = Schema.Struct({
  processId: Schema.String,
  /** The directory and the tools of its launch, which it keeps (ARCH-TOOLS-091). */
  cwd: Schema.String,
  tools: Schema.Array(LaunchToolSchema),
  functions: Text,
  outputTokens: Count,
  /** The number of the script's next nested call. */
  nextCall: Count,
  /** The time that the script held Workers. */
  activeMs: Count,
  /** When its own `timeout_ms` ends it. */
  deadlineAtMs: Schema.optionalKey(Count),
  /** The store() values and the saved variables that the engine state refers to. */
  toolState: ToolStateSnapshotSchema,
  /** What the agent saw of each file before the save. */
  reads: FileReadsSchema,
  output: OutputStateSchema,
  countedCalls: Count,
  calls: Schema.Array(ExecuteCallSchema),
  callErrors: Text,
  images: Schema.Array(Schema.Struct({ index: Count, toolUseId: Schema.String, images: Schema.Array(Image) })),
  waiting: Schema.Array(WaitingCallSchema),
  /** The bytes of the engine state, which the data of the answers follows. */
  stateBytes: Count,
})
export type SnapshotHeader = typeof SnapshotHeaderSchema.Type

export interface ScriptSnapshot {
  readonly header: SnapshotHeader
  readonly state: Uint8Array<ArrayBuffer>
}

/** A whole saved script. */
export interface SavedScriptFile extends ScriptSnapshot {
  /** The data of each answer that has some, in call order. */
  readonly data: readonly Uint8Array<ArrayBuffer>[]
}

/** What the row of the script names of its file. */
export const FileEvidenceSchema = Schema.Struct({ sha256: Schema.String, bytes: Count })
type FileEvidence = typeof FileEvidenceSchema.Type

const decodeHeader = Schema.decodeUnknownOption(Schema.fromJsonString(SnapshotHeaderSchema))

/** The bytes that one step of the hash takes, which is far less than one task slice. */
const HASH_STEP_BYTES = 4 * 1024 * 1024

function* sha256Work(parts: readonly Uint8Array[]): Generator<void, string> {
  const hash = new Bun.CryptoHasher("sha256")
  for (const part of parts) {
    for (let start = 0; start < part.byteLength; start += HASH_STEP_BYTES) {
      hash.update(part.subarray(start, start + HASH_STEP_BYTES))
      yield
    }
  }
  return hash.digest("hex")
}

/** Runs `work` until `signal` aborts, which rejects with its reason. */
function* until<T>(signal: AbortSignal, work: Generator<void, T>): Generator<void, T> {
  for (;;) {
    signal.throwIfAborted()
    const step = work.next()
    if (step.done) return step.value
    yield
  }
}

/** The file can hold every value of the script. A recognized credential is never written (ARCH-BOUNDARIES-009). A value that
 *  the detector does not know is program data, and only the owner of the private file can read it.
 *  @yields {void} Between two steps, so that a large state holds the thread only briefly. */
function* holdsSecretWork(json: Uint8Array, { state, data }: SavedScriptFile): Generator<void, boolean> {
  if (yield* jsonHoldsSecretWork(json)) return true
  if (yield* jsonHoldsSecretWork(state)) return true
  for (const bytes of data) if (yield* dataHoldsSecretWork(bytes)) return true
  return false
}

/** Writes one saved script to a private file, without a second copy of its state and without a long hold of the thread. It
 *  throws when the script takes more than `maxBytes`, when it holds a recognized credential, and when `signal` aborts. */
export async function writeScriptSnapshot(path: string, script: SavedScriptFile, { maxBytes, signal }: { readonly maxBytes: number; readonly signal: AbortSignal }): Promise<FileEvidence> {
  const { header, state, data } = script
  const json = encoder.encode(JSON.stringify(header))
  const prefix = new Uint8Array(HEADER_OFFSET)
  prefix.set(MAGIC_BYTES)
  prefix[VERSION_OFFSET] = VERSION
  new DataView(prefix.buffer).setUint32(LENGTH_OFFSET, json.length, true)
  const parts = [prefix, json, state, ...data]
  const bytes = parts.reduce((sum, { byteLength }) => sum + byteLength, 0)
  if (bytes > maxBytes) throw new Error(`it takes ${bytes} bytes, more than the limit of ${maxBytes}`)
  if (await runInTaskSlices("code-mode-snapshot-secrets", until(signal, holdsSecretWork(json, script)))) throw new Error("it held a recognized secret")
  const sha256 = await runInTaskSlices("code-mode-snapshot-hash", until(signal, sha256Work(parts)))
  await ensurePrivateRootDirectoryAsync(dirname(path))
  await writePartsAtomic(path, parts, { mode: PRIVATE_FILE_MODE, signal })
  return { sha256, bytes }
}

/** The saved script of the file, or why this build cannot read it. */
export async function readScriptSnapshot(path: string, processId: string, { sha256, bytes }: FileEvidence, maxBytes: number): Promise<SavedScriptFile | { readonly unreadable: string }> {
  const info = await stat(path).catch(() => undefined)
  if (!info?.isFile()) return { unreadable: "its saved state is gone" }
  if (info.size !== bytes || bytes > maxBytes) return { unreadable: "its saved state is damaged" }
  const content = await Bun.file(path).bytes()
  if (await runInTaskSlices("code-mode-snapshot-hash", sha256Work([content])) !== sha256) return { unreadable: "its saved state is damaged" }
  const snapshot = parse(content)
  const script = snapshot && withData(snapshot)
  return script?.header.processId === processId ? script : { unreadable: "this release cannot read its saved state" }
}

/** Splits what follows the header into the engine state and the data of the answers. */
function withData({ header, state: rest }: ScriptSnapshot): SavedScriptFile | undefined {
  const data: Uint8Array<ArrayBuffer>[] = []
  let end = header.stateBytes
  for (const { state } of header.waiting) {
    if (state.kind !== "answered" || state.data === undefined) continue
    data.push(rest.slice(end, end + state.data.bytes))
    end += state.data.bytes
  }
  if (end !== rest.byteLength) return undefined
  // The rest has a buffer of its own, so its start stays the state without a copy.
  return { header, data, state: data.length === 0 ? rest : new Uint8Array(rest.buffer.transfer(header.stateBytes)) }
}

function parse(content: Uint8Array<ArrayBuffer>): ScriptSnapshot | undefined {
  if (content.length < HEADER_OFFSET) return
  if (!MAGIC_BYTES.every((byte, index) => content[index] === byte)) return
  if (content[VERSION_OFFSET] !== VERSION) return
  const length = new DataView(content.buffer, content.byteOffset, content.byteLength).getUint32(LENGTH_OFFSET, true)
  const end = HEADER_OFFSET + length
  if (length === 0 || end > content.length) return
  const text = decodeText(content.subarray(HEADER_OFFSET, end))
  if (text === undefined) return
  const header = Option.getOrUndefined(decodeHeader(text))
  if (!header) return
  return { header, state: content.slice(end) }
}

function decodeText(bytes: Uint8Array) {
  try {
    return decoder.decode(bytes)
  } catch {
    return undefined
  }
}
