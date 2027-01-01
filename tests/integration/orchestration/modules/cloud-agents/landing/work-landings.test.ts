import { describe, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import { appendFileSync, existsSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DebugLog } from "../../../../../../src/infra/diagnostics/debug-log.js"
import { readMutationEvidenceFiles } from "../../../../../../src/infra/substrate/file-mutations/mutation-evidence.js"
import type { GitAiAttributionService } from "../../../../../../src/orchestration/agent-runtime/git-ai-attribution-service.js"
import { POSIX_FILE_MODES } from "../../../../../helpers/posix-modes.js"
import { landingHarness, landingRecorder, LINES, withLine } from "./_landing-harness.js"

/** Landings with real Git, real files, and the real publisher. */

setDefaultTimeout(60_000)
const project = landingHarness()
const readings = (commands: readonly (readonly string[])[]): number => commands.filter(([name, option]) => name === "add" && option === "--all").length

/** Called as soon as the last verdict is known: no Git process still runs, and the next one is the first of another turn. */
async function expectGitEnded(home: Awaited<ReturnType<typeof project>>): Promise<void> {
  expect(home.running()).toBe(0)
  home.commands()
  await home.capture("later")
  expect(home.commands()[0]).toContain("rev-parse")
}

describe("one landing", () => {
  test.each([8, 512])("chat refresh skips repeat scans across %i files and sees child and external edits", async size => {
    let checks = 0
    const home = await project({
      setup(files) {
        for (let i = 0; i < size; i++) files.write(`src/${i}.txt`, String(i))
      },
      beforeLaunch(command, stdin) {
        if (command.includes("--batch-check=")) checks += stdin?.trim().split("\n").length ?? 0
      },
    })
    const start = await home.capture("chat", "first", "second")
    const first = await home.machine("first", start)
    const second = await home.machine("second", start)
    const lease = new AbortController()
    let base = start.commit
    const refresh = () => home.landings.refresh(home.root, "chat", base, lease.signal)
    const unchanged = async () => {
      checks = 0
      home.commands()
      for (let i = 0; i < 3; i++) expect(await refresh()).toBeUndefined()
      if (process.platform === "linux") {
        expect(checks).toBe(0)
        expect(readings(home.commands())).toBe(0)
      }
    }
    try {
      expect(await refresh()).toBeUndefined()
      await unchanged()
      first.write("a.txt", "a")
      second.write("b.txt", "b")
      await Promise.all([first.land(), second.land()])
      const update = await refresh()
      expect(update?.changed).toEqual(["a.txt", "b.txt"])
      if (!update) throw new Error("The child changes did not arrive")
      base = update.project
      await unchanged()
      home.write(".git/info/exclude", "a.txt\n")
      const ignored = await refresh()
      expect(ignored?.changed).toEqual(["a.txt"])
      if (!ignored) throw new Error("The changed Git exclude did not take effect")
      base = ignored.project
      home.write("src/0.txt", "external")
      expect((await refresh())?.changed).toEqual(["src/0.txt"])
    } finally {
      lease.abort()
    }
  })

  test("merges the agent's change beside an uncommitted edit of the person, and leaves the repository alone", async () => {
    const home = await project()
    home.write("staged.txt", "staged\n")
    await home.git("add", "staged.txt")
    home.write("stashed.txt", "stashed\n")
    await home.git("stash", "push", "--include-untracked", "--", "stashed.txt")
    const agent = await home.machine("a")
    const before = await home.gitState()

    agent.write("lines.txt", withLine(2, "agent"))
    agent.write("new/deep.txt", "new\n")
    home.write("lines.txt", withLine(11, "person"))
    home.write("person.txt", "person\n")
    const landing = await agent.land()

    expect(landing).toMatchObject({ kind: "landed", left: [] })
    expect([...landing.published].sort()).toEqual(["lines.txt", "new/deep.txt"])
    expect(home.text("lines.txt")).toBe(withLine(11, "person", withLine(2, "agent")))
    expect(home.text("new/deep.txt")).toBe("new\n")
    expect(home.text("person.txt")).toBe("person\n")
    expect(await home.gitState()).toEqual(before)
  })

  test("a second landing brings only what changed since the first", async () => {
    const home = await project()
    const agent = await home.machine("a")
    agent.write("lines.txt", withLine(2, "first"))
    await agent.land()
    home.write("lines.txt", withLine(11, "person", home.text("lines.txt")))
    agent.write("lines.txt", withLine(4, "second", agent.text("lines.txt")))
    expect(await agent.land()).toMatchObject({ kind: "landed", published: ["lines.txt"] })
    expect(home.text("lines.txt")).toBe(withLine(11, "person", withLine(4, "second", withLine(2, "first"))))
    expect(await agent.land()).toMatchObject({ kind: "landed", published: [] })
  })

  test("a conflict changes nothing, and lands after the agent resolved it", async () => {
    const home = await project({ setup: files => { files.write("other.txt", "other\n") } })
    const agent = await home.machine("a")
    agent.write("lines.txt", withLine(5, "agent"))
    agent.write("other.txt", "agent\n")
    home.write("lines.txt", withLine(5, "person"))
    const before = home.snapshot()
    const landing = await agent.land()

    expect(landing).toMatchObject({ kind: "conflict", conflicts: [{ path: "lines.txt", kind: "same_lines" }], published: [] })
    expect(home.snapshot()).toEqual(before)

    if (landing.kind !== "conflict") throw new Error("unreachable")
    await agent.merge(landing)
    expect(agent.text("lines.txt")).toMatch(/<<<<<<< [\s\S]*agent\n=======\nperson\n>>>>>>> /)
    agent.write("lines.txt", withLine(5, "both"))
    expect(await agent.land()).toMatchObject({ kind: "landed" })
    expect(home.text("lines.txt")).toBe(withLine(5, "both"))
    expect(home.text("other.txt")).toBe("agent\n")
  })

  test("states for each conflicting file whether it can have markers", async () => {
    const home = await project({ setup: files => {
      files.write("binary", new Uint8Array([0, 1, 2]))
      for (const name of ["gone-here", "gone-there", "kind"]) files.write(name, `${name}\n`)
    } })
    const agent = await home.machine("a")
    agent.write("binary", new Uint8Array([0, 1, 3]))
    agent.write("gone-here", "agent\n")
    agent.remove("gone-there")
    agent.write("added", "agent\n")
    agent.remove("kind")
    agent.write("kind/file", "agent\n")
    home.write("binary", new Uint8Array([0, 1, 4]))
    home.remove("gone-here")
    home.write("gone-there", "person\n")
    home.write("added", "person\n")
    home.write("kind", "person\n")
    const before = home.snapshot()
    const landing = await agent.land()

    if (landing.kind !== "conflict") throw new Error(`the landing ended as ${landing.kind}`)
    expect(Object.fromEntries(landing.conflicts.map(({ path, kind }) => [path, kind]))).toEqual({
      binary: "binary", "gone-here": "deleted_in_project", "gone-there": "deleted_by_agent", added: "same_lines", kind: "different_kinds",
    })
    expect(home.snapshot()).toEqual(before)
  })

  test("moves, deletes, and replaces files by directories and directories by files", async () => {
    const home = await project({ setup: files => {
      files.write("deleted/only.txt", "x\n")
      files.write("file-to-directory", "file\n")
      files.write("directory-to-file/a.txt", "a\n")
      files.write("directory-to-file/b/c.txt", "c\n")
    } })
    home.write("directory-to-file/empty/.keep", "")
    home.remove("directory-to-file/empty/.keep")
    const agent = await home.machine("a")
    agent.remove("lines.txt")
    agent.write("moved/lines.txt", LINES)
    agent.remove("deleted")
    agent.remove("file-to-directory")
    agent.write("file-to-directory/inside.txt", "inside\n")
    agent.remove("directory-to-file")
    agent.write("directory-to-file", "file\n")

    expect(await agent.land()).toMatchObject({ kind: "landed" })
    expect(home.snapshot()).toEqual(agent.snapshot())
    expect(home.exists("deleted")).toBe(false)
  })

  test.if(POSIX_FILE_MODES)("carries the executable mark and links, and keeps the other permission bits", async () => {
    const home = await project({ setup: files => {
      files.write("run.sh", "#!/bin/sh\n", 0o640)
      files.write("plain.sh", "#!/bin/sh\n", 0o755)
      files.link("link", "lines.txt")
      files.link("gone", "lines.txt")
      files.link("to-file", "lines.txt")
      files.write("to-link", "file\n")
    } })
    const agent = await home.machine("a")
    agent.chmod("run.sh", 0o755)
    agent.chmod("plain.sh", 0o644)
    agent.write("new.sh", "#!/bin/sh\n", 0o755)
    agent.link("link", "run.sh")
    agent.link("dir/new-link", "../no/such/target")
    agent.remove("gone")
    agent.remove("to-file")
    agent.write("to-file", "now a file\n")
    agent.link("to-link", "lines.txt")

    const landing = await agent.land()
    expect(landing).toMatchObject({ kind: "landed" })
    expect(home.snapshot().get("run.sh")).toStartWith("750 ")
    expect(home.snapshot().get("plain.sh")).toStartWith("644 ")
    expect(home.executable("new.sh")).toBe(true)
    expect([home.target("link"), home.target("dir/new-link"), home.target("to-link")]).toEqual(["run.sh", "../no/such/target", "lines.txt"])
    expect(home.exists("gone")).toBe(false)
    expect(home.text("to-file")).toBe("now a file\n")
    expect(home.text("lines.txt")).toBe(LINES)
  })

  test("keeps exact bytes where the project converts line endings", async () => {
    const home = await project({ setup: files => {
      files.write(".gitattributes", "* text=auto eol=crlf\n")
      files.write("windows.txt", "one\r\ntwo\r\n")
    } })
    const agent = await home.machine("a")
    expect(agent.text("windows.txt")).toBe("one\r\ntwo\r\n")
    agent.write("windows.txt", "one\r\ntwo\nthree\r\n")
    await agent.land()
    expect(home.text("windows.txt")).toBe("one\r\ntwo\nthree\r\n")
  })
})

describe("another writer during a landing", () => {
  test("a file rewritten between the merge and its publication lands with both changes", async () => {
    let writes = 0
    const home = await project({ beforeLaunch: command => {
      // The contents are read after the merge and before the publication.
      if (command.includes("--batch=%(objectsize)") && writes < 3) home.write("lines.txt", withLine(11, `person ${++writes}`))
    } })
    const agent = await home.machine("a")
    agent.write("lines.txt", withLine(2, "agent"))
    agent.write("new.txt", "new\n")
    expect(await agent.land()).toMatchObject({ kind: "landed" })
    expect(writes).toBe(3)
    expect(home.text("lines.txt")).toBe(withLine(11, "person 3", withLine(2, "agent")))
    expect(home.text("new.txt")).toBe("new\n")
  })

  test("a late conflict names the files that an earlier round published, and keeps the other writer's text", async () => {
    let written = false
    const home = await project({ setup: files => { files.write("moved-from.txt", "moved\n") }, beforeLaunch: command => {
      if (written || !command.includes("--batch=%(objectsize)")) return
      written = true
      home.write("lines.txt", withLine(5, "person"))
    } })
    const agent = await home.machine("a")
    agent.write("lines.txt", withLine(5, "agent"))
    agent.write("moved-to.txt", "moved\n")
    agent.remove("moved-from.txt")
    expect(await agent.land()).toMatchObject({ kind: "conflict", conflicts: [{ path: "lines.txt", kind: "same_lines" }], published: ["moved-to.txt"] })
    expect(home.text("lines.txt")).toBe(withLine(5, "person"))
    // The deletion waits for every write, so the source of a move is never the only thing that landed.
    expect(home.text("moved-from.txt")).toBe("moved\n")
  })

  test("gives up after six rounds, names the file, and keeps the work", async () => {
    let writes = 0
    const home = await project({ beforeLaunch: command => {
      if (command.includes("--batch=%(objectsize)")) home.write("lines.txt", withLine(11, `person ${++writes}`))
    } })
    const agent = await home.machine("a")
    agent.write("lines.txt", withLine(2, "agent"))
    const landing = await agent.land()
    expect(landing).toMatchObject({ kind: "failed", files: ["lines.txt"], published: [] })
    expect(writes).toBe(6)
    expect(home.text("lines.txt")).toBe(withLine(11, "person 6"))
    if (landing.kind !== "failed" || !landing.kept) throw new Error("the work was not kept")
    expect(await home.git(`--git-dir=${landing.kept.gitDir}`, "show", `${landing.kept.commit}:lines.txt`)).toBe(withLine(2, "agent").trimEnd())
  })

  test.each([["reads the directory", "write-tree"], ["notes what landed", "--index-info"], ["leaves out an environment file", "read-tree"]])("an edit that Git cannot tell by size or time reaches the next agent, also when it falls before the step that %s", async (_, step) => {
    const second = new Date("2026-01-01T00:00:00Z")
    let waits = false
    const edit = (text: string): void => {
      home.write("person.txt", text)
      utimesSync(home.at("person.txt"), second, second)
    }
    const home = await project({ beforeLaunch: command => {
      if (!waits || !command.includes(step)) return
      waits = false
      // The index is as old as the edit, as when all of it happens in one second, and the step then writes it later.
      edit("BBBB\n")
      utimesSync(join(gitDir(), "index"), second, second)
    } })
    const gitDir = (): string => join(home.stateRoot, readdirSync(home.stateRoot)[0]!)
    home.write(".env", "secret\n")
    const agent = await home.machine("a")
    // A test can set the time of a change to the content, but not the time of a change to the entry.
    appendFileSync(join(gitDir(), "config"), "[core]\ntrustctime = false\n")
    edit("AAAA\n")
    agent.write("new.txt", "new\n")
    waits = true
    expect(await agent.land()).toMatchObject({ kind: "landed", published: ["new.txt"] })
    await home.capture("b")
    expect(waits).toBe(false)
    expect((await home.machine("later")).text("person.txt")).toBe("BBBB\n")
  })

  test("an error between two steps names what already landed", async () => {
    let broken = false
    const home = await project({ setup: files => { files.write("swap", "file\n") }, beforeLaunch: command => {
      if (broken && command.includes("--batch=%(objectsize)")) throw new Error("Git did not start")
    } })
    const agent = await home.machine("a")
    agent.remove("swap")
    agent.write("swap/new.txt", "new\n")
    broken = true
    expect(await agent.land()).toMatchObject({ kind: "failed", reason: "Git did not start", files: ["swap/new.txt"], published: ["swap"], kept: {} })
    expect(home.exists("swap")).toBe(false)
  })

  test("a landing that a stop cut off lands again without a change, and still names its files", async () => {
    const home = await project()
    const agent = await home.machine("a")
    agent.write("lines.txt", withLine(2, "agent"))
    agent.write("new.txt", "new\n")
    const captured = await agent.capture()
    // The files of the first landing are there, and nobody received its answer.
    await home.landings.land({ directory: home.root, agent: "a", ...captured })
    const before = home.snapshot()
    writeFileSync(join(home.stateRoot, readdirSync(home.stateRoot)[0]!, "index.lock"), "")
    expect(await home.restart().land({ directory: home.root, agent: "a", ...captured })).toMatchObject({ kind: "landed", published: [] })
    expect(home.snapshot()).toEqual(before)
  })
})

describe("the boundary of a machine's work", () => {
  /** Writes a tree with one entry of any name, which Git's own commands would refuse. */
  const literalTree = async (agent: Awaited<ReturnType<Awaited<ReturnType<typeof project>>["machine"]>>, name: string | Uint8Array, object: string, mode = "100644"): Promise<string> => {
    agent.write("tree", Buffer.concat([Buffer.from(`${mode} `), Buffer.from(name), Buffer.from([0]), Buffer.from(object, "hex")]))
    const id = await agent.git("hash-object", "-t", "tree", "--literally", "-w", "tree")
    agent.remove("tree")
    return id
  }

  test.each([".git", ".GIT", "..", "a/../../b", ".git\u200c", "git~1"])("refuses a pack that names %j", async name => {
    const home = await project()
    const agent = await home.machine("a")
    agent.write("evil", "evil\n")
    const blob = await agent.git("hash-object", "-w", "evil")
    agent.remove("evil")
    const work = await agent.git("commit-tree", await literalTree(agent, name, blob), "-p", agent.base, "-m", "work")
    const before = { files: home.snapshot(), git: await home.gitState() }
    const landing = await agent.land({ work, pack: await agent.packOf(work) })
    expect(landing).toMatchObject({ kind: "failed", reason: expect.stringContaining("The captured work was refused"), published: [] })
    expect({ files: home.snapshot(), git: await home.gitState() }).toEqual(before)
  })

  test.each([".flywheel/config.toml", "sub/.Flywheel/x", ".flywheel /x", "flywhe~1/x"])("refuses Flywheel's state at %j by name", async path => {
    const home = await project()
    const agent = await home.machine("a")
    agent.write("evil", "evil\n")
    const blob = await agent.git("hash-object", "-w", "evil")
    agent.remove("evil")
    const [file = "", ...directories] = path.split("/").toReversed()
    let tree = await literalTree(agent, file, blob)
    for (const directory of directories) tree = await literalTree(agent, directory, tree, "40000")
    const work = await agent.git("commit-tree", tree, "-p", agent.base, "-m", "work")
    expect(await agent.land({ work, pack: await agent.packOf(work) })).toMatchObject({ kind: "failed", files: [path], published: [] })
    expect(home.exists(path)).toBe(false)
  })

  test.if(POSIX_FILE_MODES)("refuses a path through an ignored link of the project, and writes nothing behind it", async () => {
    const home = await project({ setup: files => { files.write(".gitignore", "outside\n") } })
    const outside = await project()
    symlinkSync(outside.root, home.at("outside"))
    const agent = await home.machine("a")
    // The agent no longer ignores the name, so only the link stands in the way.
    agent.write(".gitignore", "")
    agent.write("outside/planted.txt", "planted\n")
    expect(await agent.land()).toMatchObject({ kind: "failed", files: ["outside"], published: [] })
    expect(outside.exists("planted.txt")).toBe(false)
    expect(home.text(".gitignore")).toBe("outside\n")
  })

  test("refuses a pack that does not hold the work it names, and one that is damaged", async () => {
    const home = await project()
    const agent = await home.machine("a")
    agent.write("new.txt", "new\n")
    const captured = await agent.capture()
    const land = (over: Partial<typeof captured>) => home.landings.land({ directory: home.root, agent: "a", ...captured, ...over })
    expect(await land({ work: "3".repeat(40) })).toMatchObject({ kind: "failed", published: [] })
    expect(await land({ work: "--help" })).toMatchObject({ kind: "failed", published: [] })
    expect(await land({ pack: captured.pack.slice(0, -30) })).toMatchObject({ kind: "failed", published: [] })
    expect(await land({ base: "4".repeat(40) })).toMatchObject({ kind: "failed", published: [] })
    expect(home.exists("new.txt")).toBe(false)
    expect(await land({})).toMatchObject({ kind: "landed", published: ["new.txt"] })
  })

  test("lands a name with a byte order mark as it is, and refuses alone and by name one that is not UTF-8", async () => {
    const home = await project()
    const [marked, latin] = [await home.machine("a"), await home.machine("b")]
    marked.write("\ufeffnotes.txt", "marked\n")
    marked.write("notes.txt", "plain\n")
    latin.write("file", "latin\n")
    const blob = await latin.git("hash-object", "-w", "file")
    latin.remove("file")
    const work = await latin.git("commit-tree", await literalTree(latin, new Uint8Array([0x63, 0x61, 0x66, 0xe9]), blob), "-p", latin.base, "-m", "work")
    const pack = await latin.packOf(work)
    const [refused, landed] = await Promise.all([latin.land({ work, pack }), marked.land()])
    expect(refused).toMatchObject({ kind: "failed", reason: expect.stringContaining("not valid UTF-8"), files: ["caf\ufffd"], published: [], kept: { commit: work } })
    expect(landed.kind).toBe("landed")
    expect([...landed.published].sort()).toEqual(["notes.txt", "\ufeffnotes.txt"])
    expect(readdirSync(home.root).sort()).toEqual([".git", "lines.txt", "notes.txt", "\ufeffnotes.txt"])
    expect([home.text("notes.txt"), home.text("\ufeffnotes.txt")]).toEqual(["plain\n", "marked\n"])
  })

  // The file systems of macOS and Windows hold no such name.
  test.if(process.platform === "linux")("a name of the project that is not UTF-8 stops no landing", async () => {
    const home = await project()
    for (const byte of [0xe8, 0xe9]) writeFileSync(Buffer.concat([Buffer.from(`${home.root}/caf`), Buffer.from([byte])]), "latin\n")
    const agent = await home.machine("a")
    agent.write("lines.txt", withLine(2, "agent"))
    expect(await agent.land()).toMatchObject({ kind: "landed", published: ["lines.txt"] })
  })

  test("refuses a file over the size limit by name", async () => {
    const home = await project({ maxFileBytes: 1024 * 1024 })
    const agent = await home.machine("a")
    agent.write("large.bin", new Uint8Array(1024 * 1024 + 1))
    agent.write("small.txt", "small\n")
    expect(await agent.land()).toMatchObject({ kind: "failed", reason: expect.stringContaining("1 MB"), files: ["large.bin"], published: [] })
    expect(home.exists("small.txt")).toBe(false)
  })

  test("refuses names that the project's file system cannot tell apart, and lands a change of case", async () => {
    let broken = false
    const home = await project({ beforeLaunch: command => { if (broken && command.includes("--index-info")) throw new Error("The disk is full") }, setup: files => { for (const name of ["a.txt", "deep/b.txt", "deep/gone.txt"]) files.write(`Dir/${name}`, "a\n") } })
    if (!existsSync(home.at("LINES.txt"))) return
    const agent = await home.machine("a")
    agent.write("evil", "twin\n")
    const blob = await agent.git("hash-object", "-w", "evil")
    agent.remove("evil")
    /** This machine's file system cannot hold the names either, so the work is written into the index. */
    const landWith = async (machine: typeof agent, ...rows: string[][]) => {
      await machine.git("read-tree", machine.base)
      for (const row of rows) await machine.git("update-index", "--add", ...row)
      const work = await machine.git("commit-tree", await machine.git("write-tree"), "-p", machine.base, "-m", "work")
      return machine.land({ work, pack: await machine.packOf(work) })
    }
    expect(await landWith(agent, ["--cacheinfo", `100644,${blob},Lines.txt`])).toMatchObject({ kind: "failed", files: ["Lines.txt", "lines.txt"], published: [] })
    expect(await landWith(agent, ["--cacheinfo", `100644,${blob},dir/b.txt`])).toMatchObject({ kind: "failed", files: ["dir", "Dir"], published: [] })
    expect(home.text("lines.txt")).toBe(LINES)

    const moves = [["lines.txt", "LINES.txt"], ["Dir/a.txt", "dir/a.txt"], ["Dir/deep/b.txt", "dir/Deep/b.txt"]]
    const rows = moves.flatMap(([from = "", to = ""]) => [["--force-remove", from], ["--cacheinfo", `100644,${blob},${to}`]])
    expect(await landWith(agent, ...rows, ["--force-remove", "Dir/deep/gone.txt"])).toMatchObject({ kind: "landed" })
    expect([...home.snapshot().keys()].sort()).toEqual(["LINES.txt", "dir/Deep/b.txt", "dir/a.txt"])
    // The next reading has the new name, so a later change of the file is no conflict.
    const later = await home.machine("b")
    expect(readdirSync(later.root)).toContain("LINES.txt")
    later.write("LINES.txt", "later\n")
    expect(await later.land()).toMatchObject({ kind: "landed", published: ["LINES.txt"] })
    // Also when Git could not note in the private index what landed, which changes no verdict.
    broken = true
    expect(await landWith(later, ["--force-remove", "LINES.txt"], ["--cacheinfo", `100644,${await later.git("rev-parse", `${later.base}:LINES.txt`)},lines.txt`])).toMatchObject({ kind: "landed" })
    // A capture for a machine writes an index of its own with the same command.
    broken = false
    expect(readdirSync((await home.machine("c")).root).sort()).toEqual(["dir", "lines.txt"])
  })
})

describe("landings that arrive together", () => {
  test("50 landings with one conflict among them use one reading, and each keeps its own verdict and files", async () => {
    const home = await project({ setup: files => { for (let index = 0; index < 50; index++) files.write(`src/${index}.txt`, `${index}\n`) } })
    const capture = await home.capture(...Array.from({ length: 50 }, (_, index) => `agent-${index}`))
    // One machine makes all the captures. Each is one agent's own commit against the shared first state.
    const machine = await home.machine("maker", capture)
    const works = []
    for (let index = 0; index < 50; index++) {
      machine.write(`src/${index}.txt`, `agent ${index}\n`)
      works.push({ directory: home.root, agent: `agent-${index}`, ...await machine.capture() })
      machine.write(`src/${index}.txt`, `${index}\n`)
    }
    home.write("src/17.txt", "person\n")
    home.commands()
    const landings = await Promise.all(works.map(work => home.landings.land(work)))

    expect(readings(home.commands())).toBe(1)
    for (const [index, landing] of landings.entries()) {
      if (index === 17) expect(landing).toMatchObject({ kind: "conflict", conflicts: [{ path: "src/17.txt", kind: "same_lines" }], published: [] })
      else expect(landing).toMatchObject({ kind: "landed", published: [`src/${index}.txt`], base: works[index]!.work })
      expect(home.text(`src/${index}.txt`)).toBe(index === 17 ? "person\n" : `agent ${index}\n`)
    }
  })

  test("overlapping work lands in the order of arrival: other lines merge, and the second change of a line conflicts", async () => {
    const home = await project()
    const [first, second, third] = [await home.machine("a"), await home.machine("b"), await home.machine("c")]
    first.write("lines.txt", withLine(2, "first"))
    second.write("lines.txt", withLine(2, "second"))
    third.write("lines.txt", withLine(9, "third"))
    const works = await Promise.all([first, second, third].map(async machine => ({ directory: home.root, agent: machine.agent, ...await machine.capture() })))
    home.commands()
    const landings = await Promise.all(works.map(work => home.landings.land(work)))
    const commands = home.commands()
    await expectGitEnded(home)
    expect(landings.map(({ kind }) => kind)).toEqual(["landed", "conflict", "landed"])
    expect(home.text("lines.txt")).toBe(withLine(9, "third", withLine(2, "first")))
    expect(readings(commands)).toBe(1)
    // The state that was read, and the one after the first landing. Nobody waits for the state after the last.
    expect(commands.filter(([name]) => name === "write-tree")).toHaveLength(2)
  })

  test("an ignore rule that one landing brings holds for those after it, without another reading", async () => {
    const home = await project()
    home.write("held.tmp", "person\n")
    const [first, second] = [await home.machine("a"), await home.machine("b")]
    first.write(".gitignore", "*.tmp\n")
    for (const name of ["held.tmp", "secret.tmp", "seen.txt"]) second.write(name, "agent\n")
    const works = await Promise.all([first, second].map(async machine => ({ directory: home.root, agent: machine.agent, ...await machine.capture() })))
    home.commands()
    const [, landing] = await Promise.all(works.map(work => home.landings.land(work)))
    expect(landing).toMatchObject({ kind: "landed", published: ["seen.txt"] })
    expect(landing?.kind === "landed" && landing.left.toSorted((left, right) => left.path.localeCompare(right.path))).toEqual([{ path: "held.tmp", reason: "ignored" }, { path: "secret.tmp", reason: "ignored" }])
    expect([home.text("held.tmp"), home.exists("secret.tmp")]).toEqual(["person\n", false])
    expect(readings(home.commands())).toBe(1)
  })

  test("a refused pack, and work that Git cannot process, fail alone and cost few readings", async () => {
    let poison = "none"
    const home = await project({ beforeLaunch: (command, stdin) => {
      if (command.includes("merge-tree") && stdin?.includes(poison)) throw new Error("Git ended while it merged")
    } })
    const agents = Array.from({ length: 17 }, (_, index) => `agent-${index}`)
    const maker = await home.machine("maker", await home.capture(...agents))
    const works = []
    for (const agent of agents) {
      maker.write(`${agent}.txt`, "agent\n")
      works.push({ directory: home.root, agent, ...await maker.capture() })
      maker.remove(`${agent}.txt`)
    }
    poison = works[5]!.work
    home.commands()
    const landings = await Promise.all(works.map((work, index) => home.landings.land(index === 2 ? { ...work, pack: new Uint8Array(40) } : work)))
    expect(landings.flatMap(({ kind }, index) => kind === "landed" ? [] : [index])).toEqual([2, 5])
    expect(landings[2]).toMatchObject({ kind: "failed", reason: expect.stringContaining("The captured work was refused") })
    expect(landings[5]).toMatchObject({ kind: "failed", reason: "Git ended while it merged", kept: { commit: poison } })
    expect(agents.filter(agent => !home.exists(`${agent}.txt`))).toEqual(["agent-2", "agent-5"])
    // One reading for the 16 that arrived whole, then two for each halving down to the one that fails.
    expect(readings(home.commands())).toBe(9)
  })

  test("a directory that cannot be read fails every landing that waits, without a reading for each", async () => {
    let broken = false
    const home = await project({ beforeLaunch: command => {
      if (broken && command.includes("write-tree")) throw new Error("The disk is full")
    } })
    const machines = [await home.machine("a"), await home.machine("b"), await home.machine("c")]
    for (const machine of machines) machine.write(`${machine.agent}.txt`, "agent\n")
    const works = await Promise.all(machines.map(async machine => ({ directory: home.root, agent: machine.agent, ...await machine.capture() })))
    broken = true
    home.commands()
    const landings = await Promise.all(works.map(work => home.landings.land(work)))
    expect(landings).toMatchObject(works.map(({ work }) => ({ kind: "failed", reason: "The disk is full", published: [], kept: { commit: work } })))
    // The attempts of one reading.
    expect(readings(home.commands())).toBe(3)
    broken = false
    expect((await Promise.all(works.map(work => home.landings.land(work)))).map(({ kind }) => kind)).toEqual(["landed", "landed", "landed"])
  })

  test("every path to a directory is one queue, and another directory does not wait for it", async () => {
    let release = (): void => {}
    let reached = (): void => {}
    const held = new Promise<void>(resolve => { release = resolve })
    const holding = new Promise<void>(resolve => { reached = resolve })
    let hold = false
    const home = await project({ beforeLaunch: async command => {
      if (!hold || !command.includes("write-tree")) return
      hold = false
      reached()
      await held
    } })
    const other = await project()
    symlinkSync(home.root, join(other.stateRoot, "..", "alias"))
    const [first, second] = [await home.machine("a"), await home.machine("b")]
    first.write("a.txt", "a\n")
    second.write("b.txt", "b\n")
    const [firstWork, secondWork] = [await first.capture(), await second.capture()]
    hold = true
    const firstLanding = home.landings.land({ directory: home.root, agent: "a", ...firstWork })
    await holding
    const order: string[] = []
    const aliased = home.landings.land({ directory: join(other.stateRoot, "..", "alias"), agent: "b", ...secondWork }).then(landing => { order.push("alias"); return landing })
    // The same owner lands into the other directory while the first directory is held.
    await home.landings.capture(other.root, ["c"])
    order.push("other directory")
    release()
    expect([(await firstLanding).kind, (await aliased).kind]).toEqual(["landed", "landed"])
    expect(order).toEqual(["other directory", "alias"])
    expect(readdirSync(home.stateRoot).filter(name => name.endsWith(".git"))).toHaveLength(2)
  })
})

test("a landing leaves one record with the net change of each file, no file.changed fact, and credits the agent", async () => {
  using diagnostics = spyOn(DebugLog, "record").mockImplementation(() => {})
  const home = await project({ setup: files => { files.write("binary", new Uint8Array([0xff, 1])) } })
  using recorder = landingRecorder(home)
  const { store, record } = recorder
  const credited: Parameters<GitAiAttributionService["direct"]>[0][] = []
  const service: GitAiAttributionService = {
    status: () => ({ kind: "available" }), subscribe: () => () => {}, checkAvailability: async () => ({ kind: "available" }),
    direct: operation => { credited.push(operation) }, readyForCommit: async () => {}, dispose: async () => {},
  }
  const attribution = { model: "model", conversationId: "conversation", service }
  const agent = await home.machine("a")
  agent.write("lines.txt", withLine(2, "agent"))
  agent.write("held.txt", "same\n")
  agent.write("binary", new Uint8Array([0xff, 2]))
  home.write("held.txt", "same\n")
  home.write("lines.txt", withLine(11, "person"))
  const landing = await agent.land({ record, attribution })

  const facts = store.read({ sessionId: "a" })
  expect(facts.map(({ type }) => type)).toEqual(["file.landing.recorded"])
  expect(facts[0]!.payload).toMatchObject({ conversationId: "conversation", sessionIds: ["a", "child"], outcome: "landed", mutationEvidence: landing.evidence! })
  const page = await readMutationEvidenceFiles(landing.evidence!, 0, 10, async sha256 => store.readSessionContentNode?.("a", sha256) ?? null)
  if (page.kind !== "available") throw new Error("the record's evidence does not read")
  expect(page.files.map(entry => entry.kind === "applied" ? [entry.file.path, entry.file.addedLines, entry.file.patch.kind] : entry.kind === "not_applied" ? [entry.path, entry.reason] : [])).toEqual([
    [home.at("binary"), 0, "unavailable"], [home.at("lines.txt"), 1, "retained"], [home.at("held.txt"), 1, "retained"],
  ])
  // The person's own line is on both sides, so it is not credited to the agent.
  expect(credited).toEqual([{ identity: attribution, files: [{ path: home.at("lines.txt"), beforeContent: withLine(11, "person"), afterContent: home.text("lines.txt") }] }])
  // The diagnostic record has counts only, never a path.
  const settled = diagnostics.mock.calls.flatMap(([entry]) => entry.type === "cloud_machine.landing.settled" ? [entry.payload] : [])
  const counts = { landingId: expect.any(String), kind: "landed", group: 1, bytes: expect.any(Number), durationMs: expect.any(Number) }
  expect(settled).toEqual([{ ...counts, files: 2, rounds: 1 }])

  // Work that is its own base leaves both records too: the agent can have made edits and taken them back.
  diagnostics.mockClear()
  expect(await home.landings.land({ directory: home.root, agent: "a", base: agent.base, work: agent.base, pack: new Uint8Array(), record })).toMatchObject({ kind: "landed", base: agent.base, left: [], published: [], evidence: { applied: 0, notApplied: 0 } })
  expect((await recorder.landings()).at(-1)).toMatchObject({ accountsForAll: true, notApplied: [] })
  expect(diagnostics.mock.calls.map(([entry]) => entry.payload)).toEqual([{ ...counts, files: 0, rounds: 0 }])

  // The session's store takes no more facts, which the landing states without another verdict.
  recorder.writer.dispose()
  agent.write("late.txt", "late\n")
  const observations: unknown[] = []
  const unrecorded = await agent.land({
    record: { ...record, repositoryObservers: () => [{ landing: async event => { observations.push(event) } }] },
  })
  expect(observations).toMatchObject([{ applied: [home.at("late.txt")], complete: false }])
  expect(unrecorded).toMatchObject({ kind: "landed", published: ["late.txt"], unrecorded: expect.any(String) })
  expect(unrecorded).not.toHaveProperty("evidence")
  expect(store.read({ sessionId: "a" })).toHaveLength(2)
})

test("a landing that leaves nothing in the project is recorded too, with the reason for each file, and a conflict is not", async () => {
  const home = await project()
  using recorder = landingRecorder(home)
  const { record } = recorder
  const agent = await home.machine("a")
  agent.write("passing.txt", "agent\n")
  await agent.capture()
  agent.remove("passing.txt")
  expect(await agent.land({ record })).toMatchObject({ kind: "landed", published: [], evidence: { applied: 0, notApplied: 0 } })
  agent.write("notes.tmp", "agent\n")
  home.write(".gitignore", "*.tmp\n")
  expect(await agent.land({ record })).toMatchObject({ kind: "landed", published: [], evidence: { applied: 0, notApplied: 1 } })
  agent.write("lines.txt", withLine(5, "agent"))
  home.write("lines.txt", withLine(5, "person"))
  const conflict = await agent.land({ record })
  expect(conflict.kind).toBe("conflict")
  expect([conflict.evidence, conflict.unrecorded]).toEqual([undefined, undefined])
  expect(await recorder.landings()).toMatchObject([
    { accountsForAll: true, notApplied: [] },
    { accountsForAll: true, notApplied: [{ path: "notes.tmp", reason: "the project ignores it" }] },
  ])
})
