import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Landing } from "../../../../../../src/orchestration/modules/cloud-agents/landing/work-landings.js"
import { POSIX_FILE_MODES } from "../../../../../helpers/posix-modes.js"
import { landingHarness, withLine } from "./_landing-harness.js"

/** What the private Git directory of a work tree keeps, with real Git and real files. */

setDefaultTimeout(60_000)
const project = landingHarness()
type Project = Awaited<ReturnType<typeof project>>

/** The text of one file in the copy that a failed landing names. */
const keptText = async (home: Project, landing: Landing, path: string): Promise<string> => {
  if (landing.kind !== "failed" || !landing.kept) throw new Error(`the landing kept nothing: ${JSON.stringify(landing)}`)
  return home.git(`--git-dir=${landing.kept.gitDir}`, "show", `${landing.kept.commit}:${path}`)
}

describe("work that did not land", () => {
  test("stays whole when the project drops what the copy borrowed and the folder that keeps it moves, until it lands and the agent is released", async () => {
    const home = await project({ maxFileBytes: 1024 * 1024 })
    home.write("staged.txt", "first\n")
    await home.git("add", "staged.txt")
    const agent = await home.machine("a")
    await home.machine("b")
    agent.write("large.bin", new Uint8Array(1024 * 1024 + 1))
    agent.write("own.txt", "own\n")
    const captured = await agent.capture()
    const landing = await agent.land(captured)
    home.write("staged.txt", "second\n")
    await home.git("add", "staged.txt")
    await home.landings.release(home.root, "b")
    await home.git("gc", "--quiet", "--prune=now")
    expect([await keptText(home, landing, "staged.txt"), await keptText(home, landing, "own.txt")]).toEqual(["first", "own"])

    const stateRoot = `${home.stateRoot}-moved`
    renameSync(home.stateRoot, stateRoot)
    const later = home.restart({ stateRoot })
    expect(await later.land({ directory: home.root, agent: "a", ...captured })).toMatchObject({ kind: "landed" })
    expect([home.text("own.txt"), home.text("staged.txt")]).toEqual(["own\n", "second\n"])
    await later.release(home.root, "a")
    expect(existsSync(home.stateRoot)).toBe(false)
    const packs = join(stateRoot, readdirSync(stateRoot)[0]!, "objects", "pack")
    expect(readdirSync(packs).filter(name => name.endsWith(".keep"))).toEqual([])
  })

  test("that came with a second store is taken in whole, also after a cut, beside what is kept here", async () => {
    let cut = false
    const home = await project({ maxFileBytes: 1024 * 1024, beforeLaunch: command => {
      if (cut && command.includes("--honor-pack-keep")) throw new Error("cut")
    } })
    home.write("staged.txt", "first\n")
    await home.git("add", "staged.txt")
    const agent = await home.machine("a")
    agent.write("large.bin", new Uint8Array(1024 * 1024 + 1))
    const landing = await agent.land()
    if (landing.kind !== "failed" || !landing.kept) throw new Error("the landing kept nothing")
    const stateRoot = `${home.stateRoot}-own`
    const own = await home.restart({ stateRoot }).capture(home.root, ["b"])
    const [name = ""] = readdirSync(stateRoot)
    const joined = join(stateRoot, `${name}.joined-1`)
    renameSync(join(home.stateRoot, name), joined)
    home.write("staged.txt", "second\n")
    await home.git("add", "staged.txt")

    cut = true
    await home.restart({ stateRoot }).measure(home.root, own.commit)
    expect(existsSync(joined)).toBe(true)
    cut = false
    await home.restart({ stateRoot }).measure(home.root, own.commit)
    expect(readdirSync(stateRoot)).toEqual([name])
    await home.git("gc", "--quiet", "--prune=now")
    const gitDir = `--git-dir=${join(stateRoot, name)}`
    expect(await home.git(gitDir, "show", `${landing.kept.commit}:staged.txt`)).toBe("first")
    expect((await home.git(gitDir, "for-each-ref", "--format=%(refname)")).split("\n")).toEqual(["refs/flywheel/a/base", "refs/flywheel/a/work", "refs/flywheel/b/base"])
  })

  test("says so when it cannot be kept", async () => {
    const home = await project({ maxFileBytes: 1024, beforeLaunch: command => {
      if (command.includes("--honor-pack-keep")) throw new Error("The disk is full")
    } })
    const agent = await home.machine("a")
    agent.write("large.bin", new Uint8Array(1025))
    const landing = await agent.land()
    expect(landing).toMatchObject({ kind: "failed", files: ["large.bin"], reason: expect.stringContaining("could not keep a copy of the work: The disk is full") })
    expect(landing).not.toHaveProperty("kept")
  })

  test("is named also when Git fails right after it was stored", async () => {
    let broken = false
    const home = await project({ beforeLaunch: command => {
      if (broken && command.includes("diff-tree")) throw new Error("Git did not start")
    } })
    const agent = await home.machine("a")
    agent.write("own.txt", "own\n")
    broken = true
    const landing = await agent.land()
    expect(landing).toMatchObject({ kind: "failed", reason: "Git did not start", published: [] })
    expect(await keptText(home, landing, "own.txt")).toBe("own")
  })

  test.each(["removed before they arrive", "replaced while it is opened"])("of a group is kept when the work tree is %s, and lands when it is back", async moment => {
    let replace = false
    const replaceTree = (): void => {
      replace = false
      renameSync(tree, `${tree}-aside`)
      writeFileSync(tree, "")
    }
    const home = await project({ beforeLaunch: command => { if (replace && command.includes("config")) replaceTree() } })
    const tree = join(home.root, "..", "trees", "one")
    await home.git("worktree", "add", "-q", "--detach", tree)
    const capture = await home.landings.capture(tree, ["a", "b"])
    const machines = [await home.machine("a", capture), await home.machine("b", capture)]
    for (const machine of machines) machine.write(`${machine.agent}.txt`, "agent\n")
    if (moment.startsWith("removed")) rmSync(dirname(tree), { recursive: true })
    else replace = true
    const landings = await Promise.all(machines.map(machine => machine.land()))
    for (const [index, { agent }] of machines.entries()) {
      expect(landings[index]).toMatchObject({ kind: "failed", published: [] })
      expect(await keptText(home, landings[index]!, `${agent}.txt`)).toBe("agent")
    }

    rmSync(dirname(tree), { recursive: true, force: true })
    await home.git("worktree", "prune")
    await home.git("worktree", "add", "-q", "--detach", tree)
    expect((await Promise.all(machines.map(machine => machine.land()))).map(({ kind }) => kind)).toEqual(["landed", "landed"])
    expect(["a.txt", "b.txt"].every(name => existsSync(join(tree, name)))).toBe(true)
  })
})

test.if(POSIX_FILE_MODES)("where links cannot be published, a link lands and is read as Git's text form", async () => {
  const home = await project()
  const agent = await home.machine("a")
  await home.git(`--git-dir=${join(home.stateRoot, readdirSync(home.stateRoot)[0]!)}`, "config", "--replace-all", "core.symlinks", "false")
  for (const target of ["lines.txt", "no/such/target"]) {
    agent.link("link", target)
    expect(await agent.land()).toMatchObject({ kind: "landed", published: ["link"] })
    expect(home.snapshot().get("link")).toEndWith(Buffer.from(target).toString("base64"))
    expect(home.snapshot().get("link")).not.toStartWith("->")
  }
})

test("where links cannot be published, a change of a link that the project holds is refused by name at once, and other work lands", async () => {
  const home = await project({ setup: files => { for (const name of ["changed", "removed"]) files.link(name, "lines.txt") } })
  const agent = await home.machine("a")
  await home.git(`--git-dir=${join(home.stateRoot, readdirSync(home.stateRoot)[0]!)}`, "config", "--replace-all", "core.symlinks", "false")
  agent.write("first.txt", "agent\n")
  expect(await agent.land()).toMatchObject({ kind: "landed", published: ["first.txt"] })

  agent.remove("removed")
  agent.remove("changed")
  agent.write("changed", "agent\n")
  agent.write("second.txt", "agent\n")
  home.commands()
  const landing = await agent.land()
  expect(landing).toMatchObject({ kind: "failed", reason: expect.stringContaining("symbolic link"), files: ["changed", "removed"], published: [] })
  expect(home.commands().filter(([name, option]) => name === "add" && option === "--all")).toHaveLength(1)
  expect(await keptText(home, landing, "second.txt")).toBe("agent")
  expect([home.target("changed"), home.target("removed"), home.exists("second.txt")]).toEqual(["lines.txt", "lines.txt", false])
})

describe("the private Git directory", () => {
  test("a conflict never sends an environment file that the project stopped tracking", async () => {
    const home = await project({ setup: files => { files.write(".env", "placeholder\n") } })
    const agent = await home.machine("a")
    await home.git("rm", "-q", "--cached", ".env")
    home.write(".env", "private\n")
    home.write(".env.local", "local\n")
    home.write("lines.txt", withLine(5, "person"))
    agent.write("lines.txt", withLine(5, "agent"))

    const conflict = await agent.land()
    if (conflict.kind !== "conflict") throw new Error(conflict.kind)
    await agent.merge(conflict)
    expect([agent.text(".env"), agent.exists(".env.local")]).toEqual(["placeholder\n", false])
    agent.write("lines.txt", withLine(5, "both"))
    agent.write(".env", "agent\n")
    expect(await agent.land()).toMatchObject({ kind: "failed", files: [".env"], kept: { commit: expect.any(String) } })
    expect(home.text(".env")).toBe("private\n")
  })

  test("a repository with SHA-256 objects lands", async () => {
    const home = await project({ git: ["--object-format=sha256"] })
    const agent = await home.machine("a")
    agent.write("lines.txt", withLine(2, "agent"))
    agent.write("new.txt", "new\n")
    expect(await agent.land()).toMatchObject({ kind: "landed" })
    expect(home.text("lines.txt")).toBe(withLine(2, "agent"))
  })

  test("refuses a directory without Git history, and a directory inside a work tree", async () => {
    const plain = await project({ git: false })
    expect(await plain.capture("a").catch((error: unknown) => error)).toHaveProperty("message", expect.stringContaining("not the top directory of a Git work tree that has a commit"))
    expect(await plain.landings.land({ directory: plain.root, agent: "a", base: "1".repeat(40), work: "2".repeat(40), pack: new Uint8Array() })).toMatchObject({ kind: "failed", reason: expect.stringContaining("Git work tree that has a commit") })
    const home = await project({ setup: files => { files.write("sub/file.txt", "x\n") } })
    expect(await home.landings.capture(home.at("sub"), ["a"]).catch((error: unknown) => error)).toHaveProperty("message", expect.stringContaining("not the top directory"))
  })

  test("a file that the project starts to ignore leaves the next reading", async () => {
    const home = await project()
    home.write("later.log", "log\n")
    await home.machine("a")
    home.write(".gitignore", "*.log\n")
    expect([...(await home.machine("b")).snapshot().keys()].sort()).toEqual([".gitignore", "lines.txt"])
  })

  test("stores again what the project's repository no longer holds", async () => {
    const home = await project()
    home.write("borrowed.txt", "borrowed\n")
    await home.git("add", "borrowed.txt")
    await home.machine("a")
    await home.git("reset", "-q")
    await home.git("gc", "--quiet", "--prune=now")
    const agent = await home.machine("b")
    expect(agent.text("borrowed.txt")).toBe("borrowed\n")
    agent.write("borrowed.txt", "agent\n")
    expect(await agent.land()).toMatchObject({ kind: "landed", published: ["borrowed.txt"] })
  })

  test("a release drops what was kept for the agent, and the directory of a removed work tree goes with the last one", async () => {
    const home = await project()
    const [first] = [await home.machine("a"), await home.machine("b")]
    first.write("lines.txt", withLine(5, "agent"))
    home.write("lines.txt", withLine(5, "person"))
    await first.land()
    const gitDir = join(home.stateRoot, readdirSync(home.stateRoot)[0]!)
    const refs = async () => (await home.git(`--git-dir=${gitDir}`, "for-each-ref", "--format=%(refname)")).split("\n")
    expect(await refs()).toEqual(["refs/flywheel/a/base", "refs/flywheel/a/state", "refs/flywheel/a/work", "refs/flywheel/b/base"])
    await home.landings.release(home.root, "a")
    expect(await refs()).toEqual(["refs/flywheel/b/base"])
    home.remove("")
    await home.landings.release(home.root, "b")
    expect(existsSync(gitDir)).toBe(false)
  })
})
