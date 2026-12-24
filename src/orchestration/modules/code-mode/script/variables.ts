import { Effect, Option, Schema } from "effect"
import { toBytes } from "psychoscript/effect"
import type { Runtime, SnapshotError } from "psychoscript/effect"
import { containsSecret } from "../../../../infra/redact-secrets.js"
import type { ToolStateChanges } from "../../../../infra/substrate/session-content-schema.js"
import type { VariablesRecord } from "../invocation/invocation-protocol.js"
import { MAX_STORE_TOTAL_CHARS, storedSize, VARIABLES_PREFIX } from "./storage.js"

// The persistent variables of a chat (ARCH-TOOLS-077). Each script restores the engine session that the branch saved,
// runs as one cell of it, and saves it again. Adapted from opencode `packages/core/src/codemode/repl.ts` and
// `zstd.bun.ts` at 29036a10c1ef18dee729fa3b8f4ff54dedc5908e (MIT, THIRD-PARTY-NOTICES.md): the save after a throw but
// not after a parse error, the value groups by content hash, the compression, and the reset after an engine change.
//
// The tool state holds compressed entries under VARIABLES_PREFIX: `root`, the session snapshot; one entry for each
// group of variables that share objects, by the hash of its bytes; and `names`, which stays readable when another
// engine build refuses the root.
const ROOT = `${VARIABLES_PREFIX}root`
const NAMES = `${VARIABLES_PREFIX}names`

const REASONS = {
  secret: "a variable that holds a recognized secret is never saved",
  limit: `the saved variables of a chat share a limit of ${MAX_STORE_TOTAL_CHARS} stored characters with store()`,
  update: "a Flywheel update changed the script engine, which reset the variables",
  response: "a response from fetch() is never saved, only what a script read from it",
}
type DropReason = keyof typeof REASONS

const NamesJson = Schema.fromJsonString(Schema.Struct({
  kept: Schema.Array(Schema.String),
  dropped: Schema.Array(Schema.Tuple([Schema.String, Schema.Literals(["secret", "limit", "update", "response"])])),
}))
const decodeNames = Schema.decodeUnknownSync(NamesJson)
const encodeNames = Schema.encodeSync(NamesJson)

/** The most dropped names that a chat remembers. The engine cannot remove a name from a session, so a session that
 *  holds more of them ends, and the next script starts a new one. */
const MAX_DROPPED_NAMES = 500
/** About what the entry of a dropped name still takes, so dropping a smaller value frees nothing. */
const DROPPED_NAME_CHARS = 160
const MAX_NAME_LIST_CHARS = 1_000

const encode = (bytes: Uint8Array): string => Bun.zstdCompressSync(bytes, { level: 1 }).toString("base64")
const decode = (text: string): Uint8Array => Bun.zstdDecompressSync(Buffer.from(text, "base64"))
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)

const namesEntry = (kept: readonly string[], dropped: readonly (readonly [string, DropReason])[]): string =>
  encode(Buffer.from(encodeNames({ kept, dropped })))

/** Checks the decoded strings of a snapshot, because JSON escapes can hide a credential. No secret pattern matches
 *  across the separator, and a private key whose lines are separate strings is still found. */
function holdsSecret(snapshot: Uint8Array): boolean {
  const strings: string[] = []
  JSON.parse(text(snapshot), (_key, value) => {
    if (typeof value === "string") strings.push(value)
    return value
  })
  return containsSecret(strings.join("\0"))
}

/** The variables that the saved functions of a group read. */
const readsOf = (group: Uint8Array): string[] =>
  Array.from(text(group).matchAll(/\["session\.cell","([^"]+)"\]/g), ([, name = ""]) => name)

const decodeRecords = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  records: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  strings: Schema.optionalKey(Schema.Array(Schema.String)),
})))

/** The variables that hold a response or a function of one, or undefined when the snapshot holds none. The engine writes
 *  the functions of a response as lost, and no other global gives a script a function that it cannot save. */
function responseNames(root: Uint8Array): string[] | undefined {
  const snapshot = text(root)
  if (!snapshot.includes('"t":"LostNative"')) return undefined
  const { records, strings } = decodeRecords(snapshot)
  const references = records.flatMap((record, holder) => Array.from(JSON.stringify(record).matchAll(/\["r",(\d+)\]/g), ([, held]) => ({ holder, held: Number(held) })))
  const holders = Map.groupBy(references, ({ held }) => held)
  // The set grows while the loop reads it.
  const reaching = new Set(records.flatMap(({ t }, id) => t === "LostNative" ? [id] : []))
  for (const id of reaching) for (const { holder } of holders.get(id) ?? []) reaching.add(holder)
  // The map of the variables lists each name before the reference to its value. A long name can be a reference too.
  const variables = records.find(({ a }) => a === "session.bindings")?.["e"]
  return !Array.isArray(variables) ? [] : variables.flatMap((item, index) => {
    if (index % 2 === 0 || !reaching.has(item[1])) return []
    const name = variables[index - 1]
    return [typeof name === "string" ? name : strings?.[name[1]] ?? ""]
  })
}

function nameList(names: readonly string[]): string {
  let list = ""
  for (const [index, name] of names.entries()) {
    if (list.length + name.length > MAX_NAME_LIST_CHARS) return `${list}${list === "" ? "" : ", and "}${names.length - index} more`
    list += list === "" ? name : `, ${name}`
  }
  return list
}

/** The compressed value groups of one session, as the engine's store for them. */
class ValueGroups {
  readonly #entries: Map<string, string>
  readonly #secrets = new Set<string>()
  /** The groups that load in another form than their entry (`yieldTo`). */
  readonly #yielded = new Map<string, Uint8Array>()

  constructor(entries: ReadonlyMap<string, string>) {
    this.#entries = new Map(entries)
  }

  put(bytes: Uint8Array): string {
    // 128 bits of the hash keep the root small, which names each group.
    const key = VARIABLES_PREFIX + new Bun.CryptoHasher("sha256").update(bytes).digest("base64url").slice(0, 22)
    if (!this.#entries.has(key)) {
      this.#entries.set(key, encode(bytes))
      if (holdsSecret(bytes)) this.#secrets.add(key)
    }
    return key
  }

  get(key: string): Uint8Array {
    return this.#yielded.get(key) ?? decode(this.entry(key))
  }

  /** Makes each variable of the group whose name is in `hostNames` load as that host global. */
  yieldTo(hostNames: ReadonlySet<string>, key: string): void {
    const group = JSON.parse(text(this.get(key)))
    for (const [index, name] of group.names.entries()) if (hostNames.has(name)) group.roots[index] = ["i", `@${name}`]
    this.#yielded.set(key, Buffer.from(JSON.stringify(group)))
  }

  entry(key: string): string {
    // SAFETY: a change saves the root together with every group that it names.
    return this.#entries.get(key)!
  }

  isSecret(key: string): boolean {
    return this.#secrets.has(key)
  }
}

interface Group {
  readonly key: string
  readonly names: readonly string[]
  readonly chars: number
  readonly lastUsed: number
}

/** The groups to drop so that `over` characters go: first each group that can never fit, then the least recently used,
 *  the larger one first. Undefined when that does not free enough. */
function excess(groups: readonly Group[], over: number, limit: number): Group[] | undefined {
  const victims: Group[] = []
  let left = over
  for (const group of groups.toSorted((a, b) => Number(b.chars > limit) - Number(a.chars > limit) || a.lastUsed - b.lastUsed || b.chars - a.chars)) {
    if (left <= 0) break
    const freed = group.chars - group.names.length * DROPPED_NAME_CHARS
    if (freed <= 0) continue
    victims.push(group)
    left -= freed
  }
  return left > 0 ? undefined : victims
}

/** The first dropped name that a script needs from the session: one that it uses itself, or that a saved function reads.
 *  A script that does not parse needs none, because it cannot start. */
function droppedUse<R>(runtime: Runtime.Runtime<R>, source: string, dropped: ReadonlyMap<string, DropReason>, bindings: readonly Runtime.SessionBinding[], groups: ValueGroups): readonly [string, DropReason] | undefined {
  // The compiler lists the names that a source uses and does not declare.
  const undeclared = (code: string): readonly string[] => {
    const compiled = runtime.compile(code)
    return compiled.ok ? compiled.value.globals : []
  }
  const keys = new Map(bindings.map(({ name, storeKey }) => [name, storeKey]))
  // The set grows while the loop reads it.
  const used = new Set(undeclared(source))
  for (const name of used) {
    // A saved function reads the new value of a variable that this script declares. The added use comes first, because
    // the compiler leaves out code after a `return`.
    if ((!keys.has(name) && !dropped.has(name)) || !undeclared(`${name};\n${source}`).includes(name)) continue
    const reason = dropped.get(name)
    if (reason !== undefined) return [name, reason]
    const key = keys.get(name)
    if (key !== undefined) for (const read of readsOf(groups.get(key))) used.add(read)
  }
  return undefined
}

/** Whether the engine starts this source: it parses, and it declares no host global at its top level. */
function canStart<R>(runtime: Runtime.Runtime<R>, source: string, hostNames: readonly string[]): boolean {
  // The names before the source would take the meaning of its leading "use strict", so it compiles as written first.
  if (!runtime.compile(source).ok) return false
  // The compiler lists each name that a source uses and does not declare, so a name that is missing is declared.
  const compiled = runtime.compile(`${hostNames.join(";")};\n${source}`)
  return compiled.ok && hostNames.every((name) => compiled.value.globals.includes(name))
}

interface Loss {
  readonly reason: Exclude<DropReason, "update">
  readonly names: readonly string[]
  readonly characters: number
}

/** Saves an idle session within `limit` characters. It drops every group that holds a secret, then the groups that
 *  exceed the limit, and adds their names to `dropped`. When that is not enough, it keeps no variable. A variable that
 *  holds a response goes too, but is no loss to report, because every script that makes a request would report one. A
 *  variable named in `hostNames` stands for the host global. */
const saveSession = Effect.fnUntraced(function* <R>(session: Runtime.Session<R>, groups: ValueGroups, dropped: Map<string, DropReason>, hostNames: ReadonlySet<string>, limit: number) {
  const losses: Loss[] = []
  const drop = (reason: DropReason, names: readonly string[]): void => {
    for (const name of names) dropped.set(name, reason)
  }
  const lose = (reason: Loss["reason"], names: readonly string[], characters: number): void => {
    losses.push({ reason, names, characters })
    drop(reason, names)
  }
  // A saved function finds a variable by its name, so the new declaration takes the value from it too.
  const clear = (names: readonly string[]) => session.eval(`let ${names.map((name) => `${name} = undefined`).join(", ")}`)
  const isKept = (name: string): boolean => !dropped.has(name) && !hostNames.has(name)
  // Each round drops at least one more name, or is the last.
  for (;;) {
    yield* session.trim({ all: true })
    const root = toBytes(yield* session.save())
    const bindings = session.bindings()
    const kept = bindings.flatMap(({ name }) => isKept(name) ? [name] : [])
    if (kept.length === 0) break
    const holding = responseNames(root)
    const responses = holding?.filter(isKept) ?? []
    if (responses.length > 0) {
      drop("response", responses)
      yield* clear(responses)
      continue
    }
    // A binding without a key stays in the root, because a changed built-in shares its value.
    const stored = [...Map.groupBy(bindings, ({ storeKey }) => storeKey)].flatMap(([key, members]): Group[] => key === undefined ? [] : [{
      key, names: members.map(({ name }) => name), chars: groups.entry(key).length, lastUsed: Math.max(...members.map(({ lastUsedCell }) => lastUsedCell)),
    }])
    // The oldest names go first, but never one that the session holds: a script would read undefined from it, where the
    // engine reports any other name as unknown.
    const held = new Set(bindings.map(({ name }) => name))
    const remembered = [...dropped].toSorted(([a], [b]) => Number(held.has(a)) - Number(held.has(b))).slice(-MAX_DROPPED_NAMES)
    const entries = new Map([[ROOT, encode(root)], [NAMES, namesEntry(kept, remembered)], ...stored.map(({ key }) => [key, groups.entry(key)] as const)])
    const characters = storedSize(entries)

    // A changed built-in holds the response, and no variable to drop.
    if (holding) {
      lose("response", kept, characters)
      break
    }
    const live = stored.filter(({ names }) => names.every(isKept))
    const secret = stored.some(({ key }) => groups.isSecret(key)) || holdsSecret(root)
    const victims = secret
      ? live.filter(({ key }) => groups.isSecret(key))
      : held.size - kept.length > MAX_DROPPED_NAMES ? undefined : excess(live, characters - limit, limit)
    if (!secret && victims?.length === 0) return { entries, kept, losses, characters }
    if (victims === undefined || victims.length === 0) {
      lose(secret ? "secret" : "limit", kept, characters)
      break
    }
    const names = victims.flatMap((group) => group.names)
    lose(secret ? "secret" : "limit", names, victims.reduce((sum, { chars }) => sum + chars, 0))
    yield* clear(names)
  }
  const entries = new Map(dropped.size === 0 ? [] : [[NAMES, namesEntry([], [...dropped].slice(-MAX_DROPPED_NAMES))]])
  if (storedSize(entries) > limit) entries.clear()
  return { entries, kept: [], losses, characters: storedSize(entries) }
})

/** What one script leaves for later scripts. */
interface SavedVariables {
  /** The change from the entries that the script started from. */
  readonly changes: ToolStateChanges[number][]
  /** For the model: which variables were lost, and why. */
  readonly notes: readonly string[]
  readonly record: VariablesRecord
}

/** What the save after a script needs of the start of that script. */
export const VariablesStart = Schema.Struct({
  /** The cell that declared each variable, before the script ran. */
  cells: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
  /** The variables of earlier scripts that this engine build could not read. */
  lost: Schema.Array(Schema.String),
  restoreMs: Schema.Number,
})

/** A script in its session, ready to run or to continue. */
interface OpenScript<R> {
  readonly session: Runtime.Session<R>
  readonly program: Runtime.Program<R, SnapshotError>
}

/** The variables of one script over the `entries` that the branch saved: it starts or continues the script with them,
 *  and saves them again after it. `globals` are the names of the host globals. A saved variable of such a name gives way
 *  to the global, which this build added after an earlier script declared the variable. */
export function makeScriptVariables(entries: ReadonlyMap<string, string>, globals: readonly string[]) {
  const hostNames = new Set(globals)
  const groups = new ValueGroups(entries)
  const savedNames = entries.get(NAMES)
  const names = savedNames === undefined ? { kept: [], dropped: [] } : decodeNames(text(decode(savedNames)))
  const keptNames = names.kept.filter((name) => !hostNames.has(name))
  const dropped = new Map<string, DropReason>(names.dropped.filter(([name]) => !hostNames.has(name)))
  const discarded = [...names.kept, ...names.dropped.map(([name]) => name)].filter((name) => hostNames.has(name))
  let started: typeof VariablesStart.Type = { cells: [], lost: [], restoreMs: 0 }
  const restore = (start: typeof VariablesStart.Type): void => {
    started = start
    for (const name of start.lost) dropped.set(name, "update")
  }

  return {
    /** For the console of the script: which variables gave way to a host global since the last save. */
    discarded: discarded.length === 0 ? undefined : `Variables of earlier scripts were discarded, because their names are functions of Code Mode now: ${nameList(discarded)}.`,

    /** What `restore` needs before `resume` continues the script in another guest. */
    started: () => started,
    restore,

    /** Restores the saved session and prepares one script in it. A script that needs a dropped variable gives its
     *  failure instead. `onStart` hears that the script starts, before its first step, because a script that never yields
     *  could not report it later. The script reads the text of its input blocks as `inputs`, before a saved variable of
     *  that name. */
    start: Effect.fnUntraced(function* <R>(runtime: Runtime.Runtime<R>, { source, inputs }: { readonly source: string; readonly inputs?: readonly (readonly [string, string])[] | undefined }, onStart?: () => void) {
      const restoring = performance.now()
      const root = entries.get(ROOT)
      // The engine refuses a snapshot of another engine build, so the first script after such an update finds none.
      const readable = root === undefined ? Option.none() : yield* Effect.option(runtime.experimental.restore(decode(root), { store: groups }))
      // The engine cannot remove a name from a session, so a variable with the name of a host global takes the value of
      // the global as its group loads. One without a group, which shares its value with a changed built-in, ends the session.
      const shadowingIn = (session: Runtime.Session<R>) => session.bindings().filter(({ name }) => hostNames.has(name))
      const restored = Option.filter(readable, (session) => shadowingIn(session).every(({ storeKey }) => storeKey !== undefined))
      const session = Option.getOrElse(restored, () => runtime.experimental.session({ store: groups }))
      const shadowing = shadowingIn(session)
      for (const { storeKey } of shadowing) if (storeKey !== undefined) groups.yieldTo(hostNames, storeKey)
      if (shadowing.length > 0) {
        yield* session.eval(shadowing.map(({ name }) => name).join(";"))
        yield* session.trim({ all: true })
      }
      const bindings = session.bindings()
      restore({
        cells: bindings.map(({ name, cellId }) => [name, cellId]),
        lost: Option.isNone(restored) ? keptNames : [],
        restoreMs: performance.now() - restoring,
      })

      // The input blocks give their own value to a dropped name.
      const missing = inputs ? new Map([...dropped].filter(([name]) => name !== "inputs")) : dropped
      const refusal = missing.size === 0 ? undefined : droppedUse(runtime, source, missing, bindings, groups)
      if (refusal !== undefined) {
        const [name, reason] = refusal
        const message = `The script did not start, because it uses '${name}', which was not saved: ${REASONS[reason]}. Declare it again before you use it.`
        return { refused: { ok: false as const, error: { kind: "ExecutionFailure" as const, message } } }
      }
      if (onStart && canStart(runtime, source, globals)) onStart()
      return { session, program: session.program(source, inputs && { bindings: { inputs: Object.fromEntries(inputs) } }) } satisfies OpenScript<R>
    }),

    /** The suspended script, ready to continue. */
    resume: <R>(runtime: Runtime.Runtime<R>, state: Uint8Array): Effect.Effect<OpenScript<R>, SnapshotError> =>
      runtime.experimental.resume(state, { store: groups }),

    /** Saves the session after the script ended, within `room` characters. `saved` is absent when the script did not
     *  start, and when it neither found nor left a variable. The Effect fails only when the engine cannot save its own
     *  state. */
    save: Effect.fnUntraced(function* <R>(session: Runtime.Session<R>, result: Runtime.Result, room: number) {
      // The engine reports this kind only for a script that it did not start, such as one that declares a host global.
      if (!result.ok && result.error.kind === "ParseError") return { result }

      const saving = performance.now()
      const { lost, restoreMs } = started
      const cells = new Map(started.cells)
      for (const { name, cellId } of session.bindings()) if (cellId !== cells.get(name)) dropped.delete(name)
      const next = yield* saveSession(session, groups, dropped, hostNames, room)
      if (entries.size === 0 && next.entries.size === 0 && next.losses.length === 0) return { result }
      const saved: SavedVariables = {
        changes: [
          ...[...entries.keys()].flatMap((key) => next.entries.has(key) ? [] : [[key] as const]),
          ...[...next.entries].filter(([key, value]) => entries.get(key) !== value),
        ],
        notes: [
          ...lost.length === 0 ? [] : [`Variables of earlier scripts are lost: ${nameList(lost)}. Reason: ${REASONS.update}. Values from store() are kept.`],
          ...next.losses.map((loss) => `Variables not saved for later scripts: ${nameList(loss.names)}. Reason: ${REASONS[loss.reason]}.`),
        ],
        record: {
          restoreMs, saveMs: performance.now() - saving, names: next.kept.length, characters: next.characters, lost: lost.length,
          dropped: next.losses.map((loss) => ({ ...loss, names: loss.names.length })),
        },
      }
      if (result.ok || next.kept.length === 0 || !result.error.message.includes("Unknown identifier '")) return { result, saved }
      // The agent may not know the names after a compaction.
      const suggestions = [...result.error.suggestions ?? [], `Saved variables: ${nameList(next.kept)}.`]
      return { result: { ...result, error: { ...result.error, suggestions } }, saved }
    }),
  }
}
