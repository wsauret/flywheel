import fuzzysort from "fuzzysort"
import { relative, sep } from "node:path"

import type { ListFilesResult } from "../../../agent-runtime/tools/files/ripgrep.js"
import type { ProjectFileEntry, ProjectFilesRequest, ProjectFilesResult } from "../../../../protocol/transcript/transcript-protocol-types.js"

/** The project's files and directories, for a person picking one to
 *  mention. The listing is the same walk the agent's list tool makes,
 *  respecting the project's ignore rules, with every directory on a file's
 *  path offered too so a mention can name a folder or step into one. It is
 *  held for a few seconds between searches: a picker asks on every
 *  keystroke, and the tree does not change between them. */

const LISTING_TTL_MS = 5_000
/** Enough for a large repository; past it the picker still searches what it
 *  has, which is the alphabetical head of the tree. */
const LISTING_LIMIT = 20_000
/** The native walk answers at most this many entries per call and descends
 *  at most this deep, so a project is read in pages. */
const WALK_PAGE = 1_000
const WALK_DEPTH = 12
const WALK_TIMEOUT_MS = 5_000
/** Flywheel's own state and the repository's object store are never
 *  something to mention. */
const NEVER_MENTIONED = [".flywheel", ".git"]
/** The repository's object store can hold more entries than the listing
 *  limit, so the walk never enters it. */
const NOT_ENTERED = ["**/.git"]

export interface ProjectFilesService {
  search(request: ProjectFilesRequest): Promise<ProjectFilesResult>
}

interface ProjectFilesDeps {
  readonly projectRoot: string
  readonly listFiles: (options: { path: string; include: "files"; depth: number; hidden: boolean; gitignore: boolean; excludeGlobs: readonly string[]; limit: number; offset: number; timeoutMs: number }) => Promise<ListFilesResult>
  readonly now?: () => number
}

export function createProjectFiles(deps: ProjectFilesDeps): ProjectFilesService {
  const now = deps.now ?? (() => Date.now())
  let listing: { readonly at: number; readonly entries: readonly Searchable[] } | undefined
  let pending: Promise<readonly Searchable[]> | undefined

  async function entries(): Promise<readonly Searchable[]> {
    if (listing !== undefined && now() - listing.at < LISTING_TTL_MS) return listing.entries
    // One walk at a time: the keystrokes that land during it share its answer.
    pending ??= walk()
      .then((walked) => {
        const files = walked
          .map((entry) => relative(deps.projectRoot, entry).split(sep).join("/"))
          .filter((path) => path.length > 0 && !NEVER_MENTIONED.some((root) => path === root || path.startsWith(`${root}/`)))
        const found = withDirectories(files)
        listing = { at: now(), entries: found }
        return found
      })
      .finally(() => { pending = undefined })
    return pending
  }

  async function walk(): Promise<string[]> {
    const walked: string[] = []
    let offset = 0
    while (walked.length < LISTING_LIMIT) {
      const page = await deps.listFiles({ path: deps.projectRoot, include: "files", depth: WALK_DEPTH, hidden: true, gitignore: true, excludeGlobs: NOT_ENTERED, limit: WALK_PAGE, offset, timeoutMs: WALK_TIMEOUT_MS })
      walked.push(...page.entries)
      if (!page.truncated || page.entries.length === 0) break
      offset = page.nextOffset
    }
    return walked
  }

  return {
    async search(request) {
      const limit = Math.max(1, Math.min(200, Math.floor(request.limit)))
      const all = await entries()
      const query = request.query.trim()
      // A folder of the project with its slash, as picking one inserts it,
      // keeps the search inside that folder (PI-INTERACTION-030).
      const typed = query.slice(0, query.lastIndexOf("/") + 1)
      const folder = all.some((entry) => entry.directory && `${entry.path}/` === typed) ? typed : ""
      const inside = folder === "" ? all : all.filter((entry) => entry.path.startsWith(folder))
      const pathInside = (entry: Searchable) => entry.path.slice(folder.length)
      const term = query.slice(folder.length)
      if (term.length === 0) {
        // Nothing typed yet is a person looking around: one level, folders first.
        const level = inside.filter((entry) => !pathInside(entry).includes("/"))
        return { entries: level.slice(0, limit).map(publicEntry), total: level.length }
      }
      // The limit applies after the order below, because fuzzysort cuts equal
      // scores in no stated order.
      const ranked = fuzzysort.go(term, inside, {
        keys: ["name", pathInside],
        // The file's own name is what a person types first; the path is
        // where it lives.
        scoreFn: (result) => Math.max((result[0]?.score ?? 0) * 2, result[1]?.score ?? 0),
        limit: 0,
        threshold: 0,
      })
      return { entries: bestMatches(ranked, limit).map((result) => publicEntry(result.obj)), total: ranked.total }
    },
  }
}

interface Searchable extends ProjectFileEntry {
  readonly name: string
  /** Kept, because ranking compares it for every match on each keystroke. */
  readonly depth: number
}

interface Match {
  readonly obj: Searchable
  readonly score: number
}

/** Whether `a` lists before `b`: the better score, then nearer the root, then by path. */
const listsBefore = (a: Match, b: Match): boolean =>
  (b.score - a.score || a.obj.depth - b.obj.depth || (a.obj.path < b.obj.path ? -1 : 1)) < 0

/** The first `limit` matches in listing order. A short query matches most of
 *  the project on each keystroke, so this never sorts them all. */
function bestMatches(matches: Iterable<Match>, limit: number): readonly Match[] {
  const best: Match[] = []
  for (const match of matches) {
    const last = best[limit - 1]
    if (last !== undefined && !listsBefore(match, last)) continue
    best.splice(best.findLastIndex((kept) => listsBefore(kept, match)) + 1, 0, match)
    if (best.length > limit) best.pop()
  }
  return best
}

const publicEntry = ({ path, directory }: Searchable): ProjectFileEntry => ({ path, directory })

/** The files plus every directory on their paths, each once, directories
 *  before files and alphabetical within: the order in which one level lists. */
function withDirectories(files: readonly string[]): Searchable[] {
  const directories = new Set<string>()
  for (const file of files) {
    const parts = file.split("/")
    for (let depth = 1; depth < parts.length; depth += 1) directories.add(parts.slice(0, depth).join("/"))
  }
  const entry = (path: string, directory: boolean): Searchable => ({ path, directory, name: path.slice(path.lastIndexOf("/") + 1), depth: path.split("/").length })
  return [
    ...[...directories].sort().map((path) => entry(path, true)),
    ...[...files].sort().map((path) => entry(path, false)),
  ]
}
