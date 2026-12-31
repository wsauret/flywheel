import { describe, expect, it, spyOn } from "bun:test"
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join, win32 } from "node:path"
import { globFilesDefinition, planGlob } from "../../../../../../src/orchestration/agent-runtime/tools/search/glob-files.js"
import * as ripgrep from "../../../../../../src/orchestration/agent-runtime/tools/files/ripgrep.js"
import { dispatchedToolContext } from "../../../../../helpers/dispatched-tool-context.js"
import { temporaryDirectories, projectFolders } from "../../../../../helpers/directories.js"

const directories = temporaryDirectories()

function tree(paths: readonly string[]): string {
  const root = realpathSync(directories("glob-files-"))
  for (const path of paths) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), "")
  }
  return root
}

interface ScanOptions { readonly dot?: boolean; readonly onlyFiles?: boolean; readonly cwd?: string }

async function scan(root: string, pattern: string, { cwd, dot, onlyFiles }: ScanOptions = {}, protectedTraversalRoots: readonly string[] = []) {
  const context = dispatchedToolContext({ executionCwd: root, ...projectFolders(root), userDataRoot: "/scratch/test-account", artifactScopeId: "session", retrievalSessionId: "session", protectedTraversalRoots })
  const result = await globFilesDefinition.execute({
    pattern, ...(cwd === undefined ? {} : { path: cwd }), ...(dot === undefined ? {} : { dot }), ...(onlyFiles === undefined ? {} : { only_files: onlyFiles }),
  }, context)
  const { scriptValue } = result
  if (typeof scriptValue !== "object" || scriptValue === null || !("paths" in scriptValue) || !Array.isArray(scriptValue.paths)) throw new Error(String(result.content))
  return scriptValue.paths.toSorted()
}

describe("the paths of a Bun.Glob scan in a script", () => {
  it("are those of Bun itself", async () => {
    const root = tree([
      "a.ts", "b.ts", "c.txt", ".dot.ts", "src/b.ts", "src/in/c.ts", "src/.hidden.ts", "src/.hidden/z.txt", ".github/w/x.yml", ".github/.h/y.yml",
      "test/t.ts", "test/unit/u.ts", "[x]/z.ts", "a,b/k.ts",
    ])
    // Windows creates a link only with a special right.
    if (process.platform !== "win32") symlinkSync(join(root, "a.ts"), join(root, "link.ts"))
    const patterns = [
      "*", "*/", "**", "**/", "**/*", "*.ts", "./*.ts", "./src/./*.ts", "src//b.ts", "src/../*.ts", "@(a|b).ts", "+(a|b).ts", "?(a).ts", "!(a).ts", "!a.ts", "!src/*.ts", "[!a].ts", "{a,b}.ts", "{a,{b,c}}.*",
      "{src,test/unit}/*.ts", "*/.hidden/*.txt", ".*/**/*.ts", ".*/**/*.yml", ".github/**/*.yml", "**/.h/*.yml", "**/.hidden.ts", "**/.hidden/**", "[.]github/w/*", "?github/w/*", "{.github,src}/**/*.yml",
      "\\[x\\]/*.ts", "src/", "src/in", "src/**", "src/**/", "src/*/", "**/**/c.ts", "**/in/**", "a.ts", ".dot.ts", "none/*.ts", "a.ts/*", "", ".", "..", "src/***.ts", "src**/*.ts", join(root, "src/*.ts"),
    ]
    // Each scan starts one process, which takes a tenth of a second on Windows, so the scans of a pattern run together.
    for (const pattern of patterns) await Promise.all([{}, { onlyFiles: false }, { dot: true }].map(async (options) => {
      const expected = [...new Bun.Glob(pattern).scanSync({ cwd: root, ...options })].map((path) => path.replaceAll("\\", "/")).toSorted()
      expect({ pattern, options, paths: (await scan(root, pattern, options)).map((path) => path.replaceAll("\\", "/")) }).toEqual({ pattern, options, paths: expected })
    }))
  })

  it("come from one walk, however many match and however deep they are", async () => {
    const deep = Array.from({ length: 14 }, (_, level) => `d${level}`).join("/")
    const root = tree([...Array.from({ length: 1_005 }, (_, index) => `many/${index}.txt`), `${deep}/deep.txt`])
    using walks = spyOn(ripgrep, "listTree")
    using pages = spyOn(ripgrep, "listFiles")
    expect(await scan(root, "**/*.txt")).toHaveLength(1_006)
    expect(walks).toHaveBeenCalledTimes(1)
    expect(pages).not.toHaveBeenCalled()
  })

  it("leave out what a listing from the same directory does not enter, also when the pattern names it", async () => {
    const root = tree(["src/a.ts", "node_modules/m/i.ts", "auth/key.ts"])
    const outside = tree(["key.ts"])
    expect(await scan(root, "node_modules/m/*.ts")).toEqual([])
    expect(await scan(root, "node_modules/m/i.ts")).toEqual([])
    expect(await scan(root, "auth/*.ts", {}, [join(root, "auth")])).toEqual([])
    // A directory that the call names as its own place stays reachable.
    expect(await scan(root, "m/*.ts", { cwd: "node_modules" })).toEqual(["m/i.ts"])
    expect(await scan(root, `${outside.replaceAll("\\", "/")}/*.ts`)).toHaveLength(1)
    await expect(scan(root, "*/../src/*.ts")).rejects.toThrow("only before its first wildcard")
  })

  it("start at the root or drive that a Windows pattern names", () => {
    const plan = (pattern: string) => {
      const { root, within, prefix, segments } = planGlob(pattern, "C:\\work", win32) ?? {}
      return [root, within, prefix, segments?.join("/")]
    }
    expect(plan("src\\*.ts")).toEqual(["C:\\work", "src", "src/", "*.ts"])
    expect(plan("C:src\\*.ts")).toEqual(["C:\\work", "src", "C:src/", "*.ts"])
    expect(plan("C:\\work\\src\\**\\*.ts")).toEqual(["C:\\work", "src", "C:\\work/src/", "**/*.ts"])
    expect(plan("\\\\?\\C:\\other\\*.ts")).toEqual(["\\\\?\\C:\\other", "", "\\\\?\\C:\\other/", "*.ts"])
    expect(plan("\\\\server\\share\\x\\*.ts")).toEqual(["\\\\server\\share\\x", "", "\\\\server\\share\\x/", "*.ts"])
    expect(plan("D:\\x\\*.ts")).toEqual(["D:\\x", "", "D:\\x/", "*.ts"])
    expect(plan("..\\other\\*.ts")).toEqual(["C:\\", "other", "../other/", "*.ts"])
  })
})
