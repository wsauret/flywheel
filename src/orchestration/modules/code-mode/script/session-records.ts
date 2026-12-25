// What Flywheel reads from the bytes that the script engine saves, because the engine has no interface for it: the
// `root` of a session, and one group for the variables that share objects. Both list records. In them `["r", 5]` stands
// for a record and `["$", 5]` for a string that occurs often. A list of values can look like such a reference, so a
// reader can find more than a value reaches, but not less.

/** The name of the object that lends its properties to scripts as variables. */
export const GLOBAL_OBJECT = "globalThis"

const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)

/** One record: its kind and its label, then its entries, properties, items or fields. */
interface SavedRecord {
  readonly t?: string
  readonly a?: string
  readonly e?: unknown
  readonly o?: unknown
  readonly v?: unknown
  readonly f?: unknown
}
interface Root {
  readonly records: readonly SavedRecord[]
  readonly strings?: readonly string[]
}
interface Group extends Root {
  readonly names: readonly string[]
  readonly roots: readonly unknown[]
  readonly sources: readonly { readonly id: string; readonly code: string }[]
}
// The engine of this build wrote or accepted these bytes, and a check of each record takes seconds for a large value.
const parseRoot = (bytes: Uint8Array): Root => JSON.parse(text(bytes))
const parseGroup = (bytes: Uint8Array): Group => JSON.parse(text(bytes))

const recordsIn = (item: unknown): number[] => Array.from(JSON.stringify(item).matchAll(/\["r",(\d+)\]/g), ([, id]) => Number(id))

/** The name and the value of each own property of an object, without the properties that have a symbol for a name. */
function propertiesOf({ records, strings }: Root, object: unknown): (readonly [string, unknown])[] {
  const [id = -1] = recordsIn(object)
  const fields = records[id]?.o
  // Each property takes three places: its name, or the index of the string, then its value and its flags.
  return !Array.isArray(fields) ? [] : fields.flatMap((key, index) => {
    const name = index % 3 !== 0 ? undefined : typeof key === "number" ? strings?.[key] : key
    return typeof name === "string" ? [[name, fields[index + 1]] as const] : []
  })
}

/** Each variable of the session, with the reference to its record. */
function variablesOf({ records, strings }: Root): (readonly [string, unknown])[] {
  const list = records.find(({ a }) => a === "session.bindings")?.e
  return !Array.isArray(list) ? [] : list.flatMap((name, index) =>
    index % 2 === 0 ? [[typeof name === "string" ? name : strings?.[name[1]] ?? "", list[index + 1]] as const] : [])
}

/** The records of the global object variable: its value and what the engine notes about it. */
function globalObjectRecords(root: Root): SavedRecord[] {
  const [id = -1] = recordsIn(variablesOf(root).find(([name]) => name === GLOBAL_OBJECT) ?? [])
  return recordsIn(root.records[id] ?? {}).flatMap((detail) => root.records[detail] ?? [])
}

/** The properties of the global object while the root itself holds it, and not a group. */
function heldProperties(root: Root): (readonly [string, unknown])[] {
  const cell = globalObjectRecords(root).find(({ t }) => t === "Cell")
  return cell === undefined ? [] : propertiesOf(root, cell.f)
}

/** The names of the properties of the global object. The root lists them while a group holds the object, so this does not
 *  load the object, and does not count as a use of it. */
export function globalObjectNames(bytes: Uint8Array): string[] {
  const root = parseRoot(bytes)
  const list = globalObjectRecords(root).find(({ t }) => t === "Array")?.v
  if (!Array.isArray(list)) return heldProperties(root).map(([name]) => name)
  return list.map((name) => typeof name === "string" ? name : root.strings?.[name[1]] ?? "")
}

/** Whether the session had the global object when it was saved. */
export const hasGlobalObject = (root: Uint8Array): boolean => text(root).includes('"globalObject":{')

/** Names of variables, and of properties of the global object. */
export interface SavedNames {
  readonly variables: readonly string[]
  readonly properties: readonly string[]
}

/** The names whose value holds a response or a function of one, or undefined when the root holds none. The engine writes
 *  the functions of a response as lost, and no other global gives a script a function that it cannot save. */
export function responseNames(bytes: Uint8Array): SavedNames | undefined {
  if (!text(bytes).includes('"t":"LostNative"')) return undefined
  const root = parseRoot(bytes)
  const holders = Map.groupBy(root.records.flatMap((record, holder) => recordsIn(record).map((held) => ({ holder, held }))), ({ held }) => held)
  // The set grows while the loop reads it.
  const reaching = new Set(root.records.flatMap(({ t }, id) => t === "LostNative" ? [id] : []))
  for (const id of reaching) for (const { holder } of holders.get(id) ?? []) reaching.add(holder)
  const holding = (values: readonly (readonly [string, unknown])[]): string[] =>
    values.flatMap(([name, value]) => recordsIn(value).some((id) => reaching.has(id)) ? [name] : [])
  return { variables: holding(variablesOf(root)).filter((name) => name !== GLOBAL_OBJECT), properties: holding(heldProperties(root)) }
}

/** One value of the group that holds the global object: a property of it, or a variable that shares an object with it. */
export interface SavedValue {
  readonly name: string
  readonly isProperty: boolean
  /** The part of the group that the value reaches, with the source of its functions. It does not follow a reference to
   *  the global object, which reaches every other property. */
  readonly text: () => string
}

/** The values of the group that holds the global object, the properties first. */
export function globalValues(bytes: Uint8Array): SavedValue[] {
  const group = parseGroup(bytes)
  const object = group.roots[group.names.indexOf(GLOBAL_OBJECT)] ?? []
  const [objectId] = recordsIn(object)
  const reached = (name: string, value: unknown): string => {
    const texts: string[] = []
    const references = new Set<string>()
    const read = (item: unknown): void => {
      const json = JSON.stringify(item) ?? ""
      texts.push(json)
      for (const [, kind, id] of json.matchAll(/\["(r|\$|code)",(\d+|"[^"]+")/g)) references.add(`["${kind}",${id}]`)
    }
    read(name)
    read(value)
    // The set grows while the loop reads it.
    for (const reference of references) {
      const [kind, id] = JSON.parse(reference)
      if (kind === "$") read(group.strings?.[id])
      else if (kind === "code") read(group.sources.find((source) => source.id === id)?.code)
      else if (id !== objectId) read(group.records[id])
    }
    return texts.join("\n")
  }
  return [
    ...propertiesOf(group, object).map(([name, value]) => ({ name, isProperty: true, text: () => reached(name, value) })),
    ...group.names.flatMap((name, index) => name === GLOBAL_OBJECT ? [] : [{ name, isProperty: false, text: () => reached(name, group.roots[index]) }]),
  ]
}

/** The variables that the saved functions in the text of a group, or of a part of one, read. */
export const readsOf = (saved: string): string[] =>
  Array.from(saved.matchAll(/\["session\.cell","([^"]+)"\]/g), ([, name = ""]) => name)
