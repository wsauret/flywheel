/**
 * The form of the list tool that only scripts call, as `Bun.Glob`: every path that a pattern matches. One walk with the
 * limits, the pruned directories and the protected roots of the list tool gives the paths, and one matcher decides.
 */

import { opendir } from "node:fs/promises"
import nodePath from "node:path"
import { Schema } from "effect"
import { displayRelativePath } from "../../../../infra/substrate/output/tools/detail-helpers.js"
import { runInTaskSlices } from "../../../../infra/process/task-scheduling.js"
import { listTree, SearchStoppedError } from "../files/ripgrep.js"
import { scriptFileTool } from "../files/script-file-call.js"
import { hasKind } from "../files/tool-paths.js"
import { PRUNED_DIR_GLOBS, prunedDirectoriesNote } from "./search-paths.js"
import { SEARCH_CPU_LIMIT_SECONDS, SEARCH_WALL_BACKSTOP_SECONDS, searchStoppedMessage } from "./search-rules.js"

const GlobFilesInput = Schema.Struct({
  pattern: Schema.String,
  path: Schema.optionalKey(Schema.String),
  dot: Schema.optionalKey(Schema.Boolean),
  absolute: Schema.optionalKey(Schema.Boolean),
  only_files: Schema.optionalKey(Schema.Boolean),
})
const decodeInput = Schema.decodeUnknownSync(GlobFilesInput)

const WILD = /[*?[\]{}()!+@\\]/

/** The entries that one step matches before it lets other work run. */
const STEP_ENTRIES = 500

/** Where a pattern walks and what it matches there. */
export interface GlobPlan {
  readonly root: string
  /** The directory below `root` that the fixed start of the pattern names, with forward slashes, or "". */
  readonly within: string
  /** The fixed start as the pattern writes it, which leads every result as in Bun. */
  readonly prefix: string
  /** What the names below `within` must match, one segment for each level or `**` for any number of them. */
  readonly segments: readonly string[]
  /** Whether the pattern ends in a slash, which only a directory matches. */
  readonly directories: boolean
}

/** Splits `pattern` for a walk from `cwd`. The walk starts at `cwd` for everything inside it, so the fixed start of a
 *  pattern never makes a pruned directory a root. The platform root or drive comes off before any wildcard is looked
 *  for, because `\\\\?\\` holds one. Undefined for a pattern that names nothing. */
export function planGlob(pattern: string, cwd: string, path: Pick<typeof nodePath, "parse" | "relative" | "resolve" | "sep"> = nodePath): GlobPlan | undefined {
  const { root: anchor } = path.parse(pattern)
  const below = path.sep === "\\" ? pattern.slice(anchor.length).replaceAll("\\", "/") : pattern.slice(anchor.length)
  const names = below.split("/").filter((name) => name !== "")
  const last = names.at(-1)
  if (last === undefined || last === "." || last === "..") return undefined
  const wild = names.findIndex((name) => WILD.test(name))
  const fixed = names.slice(0, wild < 0 ? -1 : wild)
  const segments = names.slice(fixed.length)
  if (segments.some((name) => name === "." || name === "..")) throw new Error("A Bun.Glob pattern can have . or .. only before its first wildcard.")
  const target = path.resolve(cwd, `${anchor}${fixed.join("/")}`)
  const inside = (root: string): string | undefined => {
    const relative = path.relative(root, target).replaceAll(path.sep, "/")
    return relative === ".." || relative.startsWith("../") || path.parse(relative).root !== "" ? undefined : relative
  }
  // Outside the caller's directory, the pattern itself names the root: an absolute path, or the last `..`.
  const root = inside(cwd) !== undefined ? cwd : anchor !== "" ? target : path.resolve(cwd, ...fixed.slice(0, fixed.lastIndexOf("..") + 1))
  return {
    root, within: inside(root) ?? "", segments, directories: below.endsWith("/"),
    prefix: `${anchor}${fixed.map((name) => `${name}/`).join("")}`,
  }
}

/** Matches the names of a path against the segments of a pattern as a scan of `Bun.Glob` does. `Bun.Glob` itself decides
 *  each name. Its own `match` takes a whole path and does not apply the rule for hidden names, which goes by position:
 *  without `dot`, a hidden name matches only at a segment that starts with a dot. */
function pathMatcher(segments: readonly string[], dot: boolean): (names: readonly string[]) => boolean {
  const globs = segments.map((segment) => new Bun.Glob(segment))
  const end = segments.length
  // A `**` can match no name, so what follows it is open as soon as it is. The last one takes at least one name.
  const open = (positions: Set<number>, position: number): void => {
    positions.add(position)
    if (segments[position] === "**" && position < end - 1) open(positions, position + 1)
  }
  return (names) => {
    let positions = new Set<number>()
    open(positions, 0)
    for (const name of names) {
      const next = new Set<number>()
      for (const position of positions) {
        const segment = segments[position]
        if (segment === undefined || (!dot && name.startsWith(".") && !segment.startsWith("."))) continue
        if (segment === "**") open(next, position)
        if (segment === "**" ? position === end - 1 : globs[position]?.match(name)) open(next, position + 1)
      }
      positions = next
    }
    return positions.has(end)
  }
}

export const globFilesDefinition = scriptFileTool({
  target: "directory",
  name: "list",
  action: "list",
  description: "`new Bun.Glob(pattern).scan({ cwd?, dot?, absolute?, onlyFiles? })` in a script finds every matching file. It does not enter artifact or ignored directories below `cwd`, so to look inside one, name it in `cwd`.",
  inputSchema: {
    type: "object",
    properties: { pattern: { type: "string" }, path: { type: "string" }, dot: { type: "boolean" }, absolute: { type: "boolean" }, only_files: { type: "boolean" } },
    required: ["pattern"],
    additionalProperties: false,
  },
  isConcurrencySafe: true,
  execute: async (input, context, cwd) => {
    const { pattern, dot = false, absolute = false, only_files: onlyFiles = true } = decodeInput(input)
    // The file system names a directory that does not exist.
    await (await opendir(cwd)).close()
    const plan = planGlob(pattern, cwd)
    if (plan === undefined || !await hasKind(plan.root, "directory")) return { content: "0 paths match.", outcome: "ok", scriptValue: { paths: [] } }
    const { root, within, prefix, segments, directories } = plan
    const levels = within === "" ? 0 : within.split("/").length
    try {
      const walk = await listTree({
        path: root, ...(within === "" ? {} : { within }), ...(segments.includes("**") ? {} : { depth: levels + segments.length }),
        hidden: dot || [...within.split("/"), ...segments].some((name) => name.startsWith(".")),
        excludeGlobs: PRUNED_DIR_GLOBS, ...(context.protectedTraversalRoots ? { protectedTraversalRoots: context.protectedTraversalRoots } : {}),
        cpuLimitMs: SEARCH_CPU_LIMIT_SECONDS * 1_000, timeoutMs: SEARCH_WALL_BACKSTOP_SECONDS * 1_000,
      }, context.signal)
      if (walk.entryLimitReached) return { content: `The search of '${displayRelativePath(root, context.executionCwd)}' stopped at its entry limit, so its result would miss files. Use a narrower pattern or cwd.`, outcome: "error" }
      const found = await runInTaskSlices("glob-match", (function* (): Generator<void, { readonly paths: readonly string[] } | { readonly refusal: string }> {
        // As in Bun, a `**` before a last slash takes one level.
        const matches = pathMatcher(directories && segments.at(-1) === "**" ? [...segments.slice(0, -1), "*"] : segments, dot)
        const start = within === "" ? 0 : within.length + 1
        const paths: string[] = []
        let bytes = 0
        for (const [index, entry] of walk.entries.entries()) {
          if (index > 0 && index % STEP_ENTRIES === 0) {
            const refusal = context.script?.reserveReply?.(bytes)
            if (refusal !== undefined) return { refusal }
            yield
          }
          const kind = entry.charAt(0)
          if (onlyFiles && kind !== "f" || directories && kind !== "d") continue
          const rest = entry.slice(1 + start)
          if (rest === "" || !matches(rest.split("/"))) continue
          const path = absolute ? nodePath.join(root, entry.slice(1)) : `${prefix}${rest}`
          paths.push(path)
          bytes += Buffer.byteLength(JSON.stringify(path)) + 1
        }
        const refusal = context.script?.reserveReply?.(bytes)
        return refusal === undefined ? { paths } : { refusal }
      })())
      if ("refusal" in found) return { content: found.refusal, outcome: "error" }
      const { paths } = found
      const note = prunedDirectoriesNote(walk.prunedDirectories, (directory) => displayRelativePath(nodePath.join(root, directory), context.executionCwd), "`cwd`")
      return { content: [`${paths.length} paths match.`, ...note ? [note] : []].join("\n"), outcome: "ok", scriptValue: { paths, ...note ? { note } : {} } }
    } catch (error) {
      if (error instanceof SearchStoppedError) return { content: searchStoppedMessage("list", error.stop), outcome: "error" }
      throw error
    }
  },
})
