import { describe, expect, it } from "bun:test"
import { mkdirSync, realpathSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { temporaryDirectories } from "../../../../../helpers/directories.js"
import { below, createMachinePaths, takesChange } from "../../../../../../src/orchestration/modules/cloud-agents/connection/machine-paths.js"

const directory = temporaryDirectories()
const project = "C:\\Users\\Ann Lee\\proj"
const windows = createMachinePaths([project, `${project}\\.flywheel\\sessions`], "win32")

describe("the paths of a cloud machine for a Windows computer", () => {
  it.each([
    [`${project}\\src\\a.ts`, "/mnt/c/Users/Ann Lee/proj/src/a.ts"],
    ["D:\\", "/mnt/d"],
    ["\\\\server\\share\\docs\\a.md", "/mnt/unc/server/share/docs/a.md"],
  ])("maps %p to %p and back", (here, there) => {
    expect(windows.toMachine(here)).toBe(there)
    expect(windows.toHome(there)).toBe(here)
  })

  it("reads a folder in any case and with either separator as the one folder of the machine", () => {
    expect(windows.toMachine("c:/users/ann lee/PROJ/src/a.ts")).toBe("/mnt/c/Users/Ann Lee/proj/src/a.ts")
    expect(windows.toMachine("src\\a.ts")).toBe("src/a.ts")
  })

  it("takes a path in the form of the machine, and leaves a path that only the machine has", () => {
    expect(windows.toMachine("/mnt/c/Users/Ann Lee/proj/a.ts")).toBe("/mnt/c/Users/Ann Lee/proj/a.ts")
    expect(windows.toHome("/var/out.txt")).toBe("/var/out.txt")
  })

  it("maps the paths of a command and of a text, and leaves what only starts alike", () => {
    expect(windows.commandToMachine(`cat "${project}\\my file.ts" C:/Users/Ann\\ Lee/proj/b.ts; ls ${project}2`)).toBe(`cat "/mnt/c/Users/Ann Lee/proj/my file.ts" /mnt/c/Users/Ann\\ Lee/proj/b.ts; ls ${project}2`)
    expect(windows.textToHome("Failed to read '/mnt/c/Users/Ann Lee/proj/a b.ts': line /mnt/c/Users/Ann Lee/proj/src/a.ts:12")).toBe(`Failed to read '${project}\\a b.ts': line ${project}\\src\\a.ts:12`)
  })

  it("maps only the header lines of a patch", () => {
    expect(windows.patchToMachine(`*** Update File: ${project}\\a.ts\n*** Move to: src\\b.ts\n+${project}\\a.ts`)).toBe(`*** Update File: /mnt/c/Users/Ann Lee/proj/a.ts\n*** Move to: src/b.ts\n+${project}\\a.ts`)
  })

  it("compares folders without case", () => {
    expect(below("C:\\a", "c:\\A\\b", "win32")).toBe(true)
    expect(below("C:\\a", "D:\\a\\b", "win32")).toBe(false)
  })
})

describe("the paths of a cloud machine for macOS and Linux", () => {
  const { toMachine, textToHome, namedIn } = createMachinePaths(["/w/my proj/.flywheel/sessions"], "linux")

  it("changes no path", () => {
    expect(toMachine("/w/my proj/a\\b.ts")).toBe("/w/my proj/a\\b.ts")
    expect(textToHome("/mnt/c/a")).toBe("/mnt/c/a")
  })

  it("finds the paths of a known folder that a command names", () => {
    expect(namedIn(`cat /w/my\\ proj/.flywheel/sessions/a/n\\ 1.md "/w/my proj/.flywheel/sessions/b c/d" | wc; ls '/w/my proj/.flywheel/sessions2'`)).toEqual(["/w/my proj/.flywheel/sessions/a/n 1.md", "/w/my proj/.flywheel/sessions/b c/d"])
  })

  it("does not take a neighbor for a part of a folder", () => {
    expect(below("/a/b", "/a/bc")).toBe(false)
    expect(below("/a/b", "/a/b/../c")).toBe(false)
    expect(below("/a/b", "/a/b/..c")).toBe(true)
  })
})

describe("a change of a file that a cloud machine tells of", () => {
  const folders = () => {
    const root = realpathSync(directory("cloud-machine-changes-"))
    const [workTree, sessions, outside] = [join(root, "work"), join(root, "work", ".flywheel", "sessions"), join(root, "private")]
    for (const folder of [join(workTree, ".git"), join(sessions, "s1", "scratch"), outside]) mkdirSync(folder, { recursive: true })
    symlinkSync(outside, join(workTree, "link"))
    symlinkSync(join(outside, "later"), join(workTree, "dangling"))
    symlinkSync(join(workTree, ".git"), join(workTree, "alias"))
    symlinkSync(outside, join(sessions, "s1", "scratch", "out"))
    return { workTree, sessions }
  }

  it.each(["src/new.ts", "a/../b.ts", ".gitignore", ".flywheel/sessions/s1/scratch/notes/a.md"])("is taken for %p in the work tree or a session's scratch folder", (path) => {
    const own = folders()
    expect(takesChange(`${own.workTree}/${path}`, own)).toBe(true)
  })

  it.each([
    "../private/a", "..", ".git/config", "sub/.GIT/config", "a/../.git/config", ".flywheel/flywheel.sqlite", ".flywheel/sessions/s1/owner.pid", ".flywheel/sessions/s1/scratch",
    "link/secret", "dangling", "alias/config", ".flywheel/sessions/s1/scratch/out/secret",
  ])("is refused for %p", (path) => {
    const own = folders()
    expect(takesChange(`${own.workTree}/${path}`, own)).toBe(false)
  })

  it("is refused for a relative path, whatever directory this process runs in", () => {
    const workTree = process.cwd()
    for (const path of ["src/a.ts", ".git/config"]) expect(takesChange(path, { workTree, sessions: join(workTree, ".flywheel", "sessions") })).toBe(false)
  })
})
