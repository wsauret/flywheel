import { COMMIT_ID } from "./git-reads.js"
import { LIST_MAX_BYTES, output, type Git } from "./git-run.js"

/** The version of a path that a tree does not have. Every other version is the mode and the object of the path. */
export const DELETED = "deleted"

/** One character for each byte of a path, because Git allows a path that is not UTF-8. */
export type RawPath = string
export const rawPath = (path: string): RawPath => Buffer.from(path).toString("latin1")
export const pathText = (path: RawPath) => Buffer.from(path, "latin1").toString()

/** A change of the tree `base`: to another tree, or to exact versions of some paths. */
export type Step = {
  readonly base: string
  /** The tree may not have the base of the step. In a path where the step conflicts, only the step is left out, and the
   *  steps after it still count there. */
  readonly yields?: boolean
} & ({ readonly result: string } | { readonly versions: ReadonlyMap<RawPath, string> })

/** The versions of a path that could not be separated. */
export interface Omitted {
  /** In the tree that the steps were applied to. */
  readonly onto: string
  /** Before the first step that changes it. */
  readonly first: string
  /** After the last step that changes it. */
  readonly last: string
  /** Only steps that yield were left out. */
  readonly yielded?: boolean
}

interface Change {
  readonly path: RawPath
  readonly before: string
  readonly after: string
  readonly yields?: boolean | undefined
}

/** One comparison reads the changes of all the session's segments at once. */
export const HISTORY_MAX_BYTES = 64 * 1024 * 1024

/** The changes of each pair of trees. */
export async function changesOf(git: Git, pairs: readonly { readonly base: string; readonly result: string }[]): Promise<Change[][]> {
  if (!pairs.length) return []
  const input = pairs.map(({ base, result }) => `${base} ${result}\n`).join("")
  const raw = await git.run(["diff-tree", "--stdin", "-r", "--raw", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-abbrev", "-z"], HISTORY_MAX_BYTES, [0], input)
  const parts = Buffer.from(raw.bytes).toString("latin1").split("\0")
  const steps: Change[][] = []
  for (let i = 0; i < parts.length; i += 2) {
    // Git writes the two trees of each pair on a line before the first change of the pair.
    const names = (parts[i] ?? "").split("\n")
    const change = names.pop()
    for (const _ of names) steps.push([])
    if (!change) continue
    const [from = "", to, old, id] = change.split(" ")
    const path = parts[i + 1]
    const step = steps.at(-1)
    if (!step || !path || !to || !old || !id) throw new Error("Incomplete Git result")
    step.push({ path, before: from === ":000000" ? DELETED : `${from.slice(1)} ${old}`, after: to === "000000" ? DELETED : `${to} ${id}` })
  }
  if (raw.cut || steps.length !== pairs.length) throw new Error("Incomplete Git result")
  return steps
}

/** The version in `to` of each path that differs from `from`. */
export async function versionsOf(git: Git, from: string, to: string) {
  const versions = new Map<string, string>()
  for (const { path, after } of (await changesOf(git, [{ base: from, result: to }])).flat()) {
    const name = pathText(path)
    if (name.includes("\uFFFD")) throw new Error("Cannot read all Git paths.")
    versions.set(name, after)
  }
  return versions
}

const quoted = (path: RawPath) => `"${path.replace(/[^ !#-[\]-~]/g, byte => `\\${byte.charCodeAt(0).toString(8).padStart(3, "0")}`)}"`
const remove = (path: RawPath) => `D ${quoted(path)}\n`
const look = (path: RawPath) => `ls ${quoted(path)}\n`

const commitHeader = (ref: string) => `commit ${ref}\ncommitter Review <review@localhost> 1000000000 +0000\ndata 0\n`
// The commits need no ref once Git has answered.
const dropRef = (ref: string, idLength: number) => `reset ${ref}\nfrom ${"0".repeat(idLength)}\n\n`

/** Runs `commands` of fast-import on each tree, in one process, and answers what every `ls` among them printed, in order.
 *  Git loads only the folders that a command names, so the work does not grow with the tree. */
async function onTrees(git: Git, edits: readonly { readonly tree: string; readonly commands: string }[]): Promise<string[]> {
  const [first] = edits
  if (!first) return []
  const ref = `refs/trees/${crypto.randomUUID()}`
  const script = edits.map(({ tree, commands }) => `${commitHeader(ref)}M 040000 ${tree} ""\n${commands}\n`).join("")
  // A file system that ignores case makes Git configure the repository so, and fast-import would then mix up two paths.
  const answers = await output(git, ["-c", "core.ignorecase=false", "-c", "core.quotepath=on", "fast-import", "--quiet"], script + dropRef(ref, first.tree.length), HISTORY_MAX_BYTES)
  return answers.split("\n").slice(0, -1)
}

/** The version that one line of `ls` names. A folder is no version of a file. */
function versionIn(line: string | undefined): string {
  if (line === undefined) throw new Error("Incomplete Git result")
  const [, mode, id] = /^(1\d{5}) \w+ ([0-9a-f]+)\t/.exec(line) ?? []
  return mode && id ? `${mode} ${id}` : DELETED
}

/** The version of each of `paths` in `tree`. */
export async function versionsIn(git: Git, tree: string, paths: readonly RawPath[]): Promise<Map<RawPath, string>> {
  if (!paths.length) return new Map()
  const answers = await onTrees(git, [{ tree, commands: paths.map(look).join("") }])
  return new Map(paths.map((path, index) => [path, versionIn(answers[index])]))
}

const isFolder = (line: string | undefined) => line?.startsWith("040000 ") === true

/** The tree `tree` with exactly these versions in it. */
export async function treeWith(git: Git, tree: string, versions: Iterable<readonly [path: RawPath, version: string]>): Promise<string> {
  const removed: string[] = []
  const added: string[] = []
  for (const [path, version] of versions) {
    if (version === DELETED) removed.push(remove(path))
    else added.push(`M ${version} ${quoted(path)}\n`)
  }
  // Removals come first, so that a file can take the place of a folder.
  const [answer] = await onTrees(git, [{ tree, commands: `${removed.join("")}${added.join("")}ls ""\n` }])
  const id = /^040000 tree ([0-9a-f]+)\t/.exec(answer ?? "")?.[1]
  if (!id) throw new Error("Incomplete Git result")
  return id
}

interface Overlap {
  readonly ours: string
  readonly base: string
  readonly theirs: string
}

const isFile = (version: string) => version.startsWith("100")

/** Merges the contents of unrelated files in one Git merge, in which the name of each file is its place in the list.
 *  An answer is undefined for a conflict. Each file exists on all sides, so Git finds no rename between them.
 *  `merge-tree` takes commits, and a Git without `merge-tree --merge-base` finds the base only as their parent. */
async function mergeContents(git: Git, files: readonly Overlap[]) {
  const [first] = files
  if (!first) return []
  const ref = `refs/merge/${crypto.randomUUID()}`
  const commit = (mark: number, side: keyof Overlap) =>
    commitHeader(ref).replace("\n", `\nmark :${mark}\n`) + `${mark > 1 ? "from :1\n" : ""}deleteall\n`
    + files.map((file, index) => `M ${file[side]} ${index}\n`).join("") + "\n"
  const script = `${commit(1, "base")}${commit(2, "ours")}${commit(3, "theirs")}get-mark :2\nget-mark :3\n${dropRef(ref, first.ours.length - "100644 ".length)}`
  const [ours = "", theirs = ""] = (await output(git, ["fast-import", "--quiet"], script)).split("\n")
  const answer = await git.run(["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", ours, theirs], LIST_MAX_BYTES, [0, 1])
  const [tree, ...conflicts] = answer.stdout.split("\0")
  if (answer.cut || !tree || !COMMIT_ID.test(tree) || (answer.exitCode && !conflicts[0])) throw new Error("Cannot separate these changes.")
  const merged = new Map((await output(git, ["ls-tree", "-z", tree])).split("\0").map(entry => {
    const [version = "", name = ""] = entry.split("\t")
    return [name, version.replace(" blob ", " ")] as const
  }))
  return files.map((_, index) => {
    const version = merged.get(`${index}`)
    if (!version) throw new Error("Incomplete Git result")
    return conflicts.includes(`${index}`) ? undefined : version
  })
}

/** The folders that hold `path`, from the inside out.
 *  @yields {RawPath} each folder */
function* foldersOf(path: RawPath) {
  for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) yield path.slice(0, end)
}

/** Whether one of `trees` has the whole change of each step already, because it changes nothing there. The number of
 *  processes does not grow with the steps. */
export async function heldIn(git: Git, steps: readonly { readonly base: string; readonly result: string; readonly trees: readonly string[] }[]): Promise<boolean[]> {
  const changes = await changesOf(git, steps)
  const places = steps.flatMap(({ trees }, step) => trees.map(tree => ({ step, tree, changes: changes[step] ?? [] })))
  const found = (await onTrees(git, places.map(({ tree, changes: paths }) => ({ tree, commands: paths.map(({ path }) => look(path)).join("") })))).values()
  const held = steps.map(() => false)
  const merges = places.flatMap(({ step, changes: paths }) => {
    const overlaps = paths.flatMap(({ before, after }) => {
      const ours = versionIn(found.next().value)
      return ours === after ? [] : [{ ours, base: before, theirs: after }]
    })
    if (!overlaps.length) held[step] = true
    return overlaps.every(({ ours, base, theirs }) => ours !== base && [ours, base, theirs].every(isFile)) ? [{ step, overlaps }] : []
  }).filter(({ step }) => !held[step])
  const merged = (await mergeContents(git, merges.flatMap(({ overlaps }) => overlaps))).values()
  for (const { step, overlaps } of merges) {
    const same = overlaps.map(({ ours }) => merged.next().value === ours)
    if (same.every(Boolean)) held[step] = true
  }
  return held
}

interface Path {
  /** The version in the tree that the steps are applied to. */
  readonly before: string
  now: string
  readonly omitted: Omitted
  /** What the steps did to the path, and is not applied yet. */
  changes: Change[]
  /** That tree has a file at a folder of this path, or other files in a folder at this path, and no step touches them. */
  readonly blocked: boolean
}

/** Those of `folders` in `onto` that hold a file that no step touches. */
async function foldersWithOthers(git: Git, onto: string, folders: readonly RawPath[], touched: ReadonlyMap<RawPath, string>) {
  if (!folders.length) return new Set<RawPath>()
  const names = new Set(folders)
  // A touched path that is a folder itself stays, because its removal would take the files of others with it.
  const files = [...touched].flatMap(([path, version]) => version !== DELETED && foldersOf(path).some(folder => names.has(folder)) ? [path] : [])
  const answers = (await onTrees(git, [{ tree: onto, commands: [...files.map(remove), ...folders.map(look)].join("") }])).values()
  return new Set(folders.filter(() => isFolder(answers.next().value)))
}

/** Each path that a step changes, as it is in `onto`. Nothing that the steps do not touch is read, so other people's
 *  commits between them cost nothing. */
async function touchedPaths(git: Git, onto: string, steps: readonly Step[]): Promise<Map<RawPath, Path>> {
  const pairs = await changesOf(git, steps.filter(step => "result" in step))
  const exact = steps.flatMap(step => "versions" in step ? [step] : [])
  const touched = new Set([...pairs.flatMap(changes => changes.map(({ path }) => path)), ...exact.flatMap(({ versions }) => [...versions.keys()])])
  // Only a path that a step adds can meet a file or a folder of the same name.
  const added = new Set([
    ...pairs.flatMap(changes => changes.flatMap(({ path, before }) => before === DELETED ? [path] : [])),
    ...exact.flatMap(({ versions }) => [...versions].flatMap(([path, version]) => version === DELETED ? [] : [path])),
  ])
  const folders = new Set([...added].flatMap(path => [...foldersOf(path)]).filter(folder => !touched.has(folder)))
  const answers = (await onTrees(git, [
    ...exact.map(({ base, versions }) => ({ tree: base, commands: [...versions.keys()].map(look).join("") })),
    { tree: onto, commands: [...touched, ...folders, ...added].map(look).join("") },
  ])).values()
  const next = () => answers.next().value
  const known = exact.map(({ versions }) => [...versions].map(([path, after]): Change => ({ path, before: versionIn(next()), after })))
  const versions = new Map([...touched].map(path => [path, versionIn(next())]))
  const files = new Set([...folders].filter(() => versionIn(next()) !== DELETED))
  const occupied = await foldersWithOthers(git, onto, [...added].filter(() => isFolder(next())), versions)
  const changes = Map.groupBy(steps.flatMap(step =>
    (("result" in step ? pairs.shift() : known.shift()) ?? []).map((change): Change => ({ ...change, yields: step.yields }))), ({ path }) => path)
  return new Map([...versions].map(([path, before]): [RawPath, Path] => {
    const own = changes.get(path) ?? []
    return [path, {
      before, now: before, changes: own,
      omitted: { onto: before, first: own[0]?.before ?? before, last: own.at(-1)?.after ?? before },
      blocked: occupied.has(path) || (files.size > 0 && foldersOf(path).some(folder => files.has(folder))),
    }]
  }))
}

/** Applies the change of each step to the tree `onto`, in order, as a merge without rename detection does.
 *
 *  A path that is still as the step found it takes the version that the step left. Only a file whose content both sides
 *  changed needs Git, which merges all such files together. So the number of processes grows with the number of overlaps
 *  in one file, never with the number of steps. A path that cannot be separated stays as `onto` has it and goes to
 *  `omit`. That includes each path that the steps cannot add beside a file or a folder of the same name. */
export async function replay(git: Git, onto: string, steps: readonly Step[], omit: Map<string, Omitted>): Promise<string> {
  const paths = await touchedPaths(git, onto, steps)
  const leaveOut = (path: RawPath, file: Path) => {
    file.now = file.before
    file.changes = []
    omit.set(pathText(path), file.omitted)
  }
  const refuse = (path: RawPath, file: Path, yields: boolean | undefined) => {
    if (yields) omit.set(pathText(path), { ...file.omitted, yielded: true })
    else leaveOut(path, file)
  }
  for (let open = [...paths]; open.length;) {
    const overlaps = open.flatMap(([path, file]) => {
      for (let change = file.changes.shift(); change; change = file.changes.shift()) {
        const { before, after, yields } = change
        const [next] = file.changes
        // A change that the next step reverses must not touch what others did to the file since.
        if (!yields && file.now === file.before && next?.before === after && next.after === before) file.changes.shift()
        else if (file.now === before) file.now = after
        else if (file.now === after) continue
        else if ([file.now, before, after].every(isFile)) return [{ path, file, yields, ours: file.now, base: before, theirs: after }]
        else refuse(path, file, yields)
      }
      return []
    })
    const merged = await mergeContents(git, overlaps)
    for (const [index, { path, file, yields }] of overlaps.entries()) {
      const version = merged[index]
      if (version) file.now = version
      else refuse(path, file, yields)
    }
    open = overlaps.map(({ path, file }) => [path, file])
  }
  // `onto` has no collision, so each one goes when its changed paths are left out. That can bring back a file, which can
  // meet another path.
  for (let settled = false; !settled;) {
    settled = true
    const collides = (path: RawPath, file: Path) => {
      if (file.now === file.before) return
      leaveOut(path, file)
      settled = false
    }
    for (const [path, file] of paths) {
      if (file.now === DELETED) continue
      if (file.blocked) collides(path, file)
      for (const folder of foldersOf(path)) {
        const other = paths.get(folder)
        if (!other || other.now === DELETED || file.now === DELETED) continue
        collides(path, file)
        collides(folder, other)
      }
    }
  }
  const changed = [...paths].flatMap(([path, { before, now }]) => now === before ? [] : [[path, now] as const])
  return changed.length ? treeWith(git, onto, changed) : onto
}