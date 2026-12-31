import { describe, expect, test } from "bun:test"

import { createProjectFiles } from "../../../../../../src/orchestration/app-service/projections/files/project-files"

const walk = (entries: string[]) => {
  const calls: number[] = []
  let now = 0
  const service = createProjectFiles({
    projectRoot: "/work/project",
    now: () => now,
    listFiles: async ({ offset, limit }) => {
      calls.push(now)
      const page = entries.slice(offset, offset + limit)
      return { entries: page, truncated: offset + limit < entries.length, nextOffset: offset + limit, limit, traversalIssues: 0, entryLimitReached: false }
    },
  })
  return { service, calls, advance: (ms: number) => { now += ms } }
}

describe("project files for mentions", () => {
  test("ranks mentionable paths from one shared listing until it expires", async () => {
    const { service, calls, advance } = walk([
      "/work/project/src/app/composer.tsx",
      "/work/project/src/app/copy.ts",
      "/work/project/.flywheel/flywheel.sqlite",
      "/work/project/.git/HEAD",
      "/work/project/.github/workflows/ci.yml",
      "/work/project/README.md",
    ])
    // A bare query is the top level, folders first; nothing under .git or .flywheel.
    const [top, ranked] = await Promise.all([
      service.search({ query: "", limit: 10 }),
      service.search({ query: "compo", limit: 10 }),
    ])
    expect(top.entries).toEqual([{ path: ".github", directory: true }, { path: "src", directory: true }, { path: "README.md", directory: false }])
    expect(top.total).toBe(3)
    expect(ranked.entries[0]).toEqual({ path: "src/app/composer.tsx", directory: false })
    expect(ranked.entries.map((entry) => entry.path)).not.toContain("README.md")
    // A folder on a file's path is offered too, so a mention can name it.
    expect((await service.search({ query: "app", limit: 10 })).entries[0]).toEqual({ path: "src/app", directory: true })
    // A loose abbreviation that only the path matches is a weak match, and still offered.
    expect((await service.search({ query: "apcr", limit: 10 })).entries.map((entry) => entry.path)).toContain("src/app/composer.tsx")
    expect(calls).toEqual([0])
    advance(6_000)
    expect((await service.search({ query: "zzz", limit: 10 })).entries).toEqual([])
    expect(calls).toEqual([0, 6_000])
  })

  test("a folder and its slash list only what is inside it", async () => {
    const { service } = walk([
      "/work/project/src/app/view/composer.tsx",
      "/work/project/src/app/index.ts",
      "/work/project/src/apples/x.ts",
      "/work/project/webview/src/app/app.tsx",
      "/work/project/webview/src/app/index.ts",
    ])
    const paths = async (query: string) => (await service.search({ query, limit: 10 })).entries.map((entry) => entry.path)
    // Its own files and folders, folders first, as a bare query lists the top level.
    expect(await service.search({ query: "src/app/", limit: 1 })).toEqual({ entries: [{ path: "src/app/view", directory: true }], total: 2 })
    expect(await paths("src/app/")).toEqual(["src/app/view", "src/app/index.ts"])
    expect(await paths("src/app/index")).toEqual(["src/app/index.ts"])
    expect(await paths("src/app/composer")).toEqual(["src/app/view/composer.tsx"])
    // The folder is already chosen, so its own path matches nothing.
    expect(await paths("src/app/src")).toEqual([])
    // A path that names no folder of the project is still a search.
    expect(await paths("app/index")).toEqual(["src/app/index.ts", "webview/src/app/index.ts"])
  })

  test("equal matches rank from the root down, also past the limit", async () => {
    const { service } = walk(["docs/a/README.md", "webview/README.md", "bench/README.md", "README.md"].map((path) => `/work/project/${path}`))
    const search = (limit: number) => service.search({ query: "readme", limit })
    expect((await search(10)).entries.map((entry) => entry.path)).toEqual(["README.md", "bench/README.md", "webview/README.md", "docs/a/README.md"])
    expect(await search(1)).toEqual({ entries: [{ path: "README.md", directory: false }], total: 4 })
  })

  test("reads a large project in pages and joins them", async () => {
    const many = Array.from({ length: 2_500 }, (_, i) => `/work/project/f${String(i).padStart(4, "0")}.ts`)
    const { service, calls } = walk(many)
    const all = await service.search({ query: "", limit: 5 })
    expect(all.total).toBe(2_500)
    expect(all.entries.map((entry) => entry.path)).toEqual(["f0000.ts", "f0001.ts", "f0002.ts", "f0003.ts", "f0004.ts"])
    expect(calls.length).toBe(3)
  })
})
