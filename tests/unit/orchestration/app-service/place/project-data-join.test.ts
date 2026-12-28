import { describe, expect, it, spyOn } from "bun:test"
import { Database } from "bun:sqlite"
import * as fs from "node:fs"
import { join } from "node:path"

import { Log } from "../../../../../src/infra/diagnostics/log.js"
import { accountProjectDirectories } from "../../../../../src/infra/platform/files/directory-authorities.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"
import type { InFlightPayload } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { stubIn } from "../../../../../src/orchestration/workspace-state/moved-store.js"
import { accountAt, temporaryDirectories } from "../../../../helpers/directories.js"
import { addChat, chatsOf, Cut, cutAt, epochOf, machine, raiseVersionInLog, readStore, write } from "./_place-fixture.js"

const temporaryDirectory = temporaryDirectories()

const notesOf = (stateDir: string, id: string): readonly string[] => readStore(stateDir, (db) =>
  db.query<{ name: string }, [string]>("select json_extract(payload, '$.name') as name from event where session_id = ? and type = 'test.note' order by seq").all(id).map(({ name }) => name))

function addNote(stateDir: string, id: string, name: string): void {
  const store = createSqliteEventStore(join(stateDir, "flywheel.sqlite"))
  try {
    store.append({ aggregateId: `session:${id}`, type: "test.note", version: 1, timestamp: 2, actor: "system", sessionId: id, payload: { name } })
  } finally {
    store.close()
  }
}

const CONTAINER = { installation: "container", lane: "installed" }
const HERE = { installation: "here", lane: "installed" }
const AGENT_START = { commit: "c", ignoreRules: { excludes: "", pathspecs: [] }, checkout: { format: "sha1", head: "h", shallow: "", lineEndings: {} } }
const agentCell = (projectRoot: string, owner: Partial<typeof HERE>, losses = 0) =>
  ({ version: 1, owner: { ...owner, projectRoot }, start: { directory: projectRoot, ...AGENT_START }, work: { base: "c", conflicts: [], conflicted: 0, blocked: 0 }, losses, settled: true })
const holdCell = (projectRoot: string) => ({ version: 1, owner: { installation: "container", lane: "installed", projectRoot }, imageArn: "arn", imageVersion: "1", requestedAtMs: 1 })
const captureFile = (directory: string, pack: string) => `${JSON.stringify({ version: 1, directory, base: "b", work: "w", changed: [], conflicts: [], omitted: [], atMs: 1 })}\n${pack}`
const gitName = (directory: string) => `${new Bun.CryptoHasher("sha256").update(directory).digest("hex").slice(0, 16)}.git`

const putCell = (stateDir: string, id: string, kind: string, cell: InFlightPayload): void => {
  readStore(stateDir, (db) => { db.query("insert into in_flight (session_id, kind, key, payload) values (?, ?, 'cell', ?)").run(id, kind, JSON.stringify(cell)) })
}

/** Gives `theirs` in the second store the unfinished work of a cloud agent, and `ours` in the entry work of its own. */
function addCloudWork({ former, root, ours, theirs, ...project }: Awaited<ReturnType<typeof projectWithSecondStore>>): void {
  const entry = project.entry()
  putCell(former, theirs, "cloud-machine.agent", agentCell("/work/proj", CONTAINER))
  putCell(former, theirs, "cloud-machine.hold", holdCell("/work/proj"))
  putCell(entry, ours, "cloud-machine.agent", agentCell(root, HERE))
  for (const [stateDir, id, directory, text] of [[former, theirs, "/work/proj", "theirs"], [entry, ours, root, "ours"]] as const) {
    write(join(stateDir, "cloud-agents", "captures", id), captureFile(directory, text))
    write(join(stateDir, "cloud-agents", "git", gitName(directory), "HEAD"), text)
  }
}

function expectCloudWork({ former, root, ours, theirs, ...project }: Awaited<ReturnType<typeof projectWithSecondStore>>): void {
  const entry = project.entry()
  const cells = (id: string, kind: string): unknown[] => readStore(entry, (db) => db.query<{ payload: string }, [string, string]>("select payload from in_flight where session_id = ? and kind = ?").all(id, kind).map(({ payload }) => JSON.parse(payload)))
  // Any installation can land the work, and only the container's can end its machine.
  expect(cells(theirs, "cloud-machine.agent")).toEqual([agentCell(root, {})])
  expect(cells(theirs, "cloud-machine.hold")).toEqual([holdCell(root)])
  expect(cells(ours, "cloud-machine.agent")).toEqual([agentCell(root, HERE)])
  const work = join(entry, "cloud-agents")
  const texts = (folder: string, file = "") => Object.fromEntries(fs.readdirSync(join(work, folder)).map((name) => [name, fs.readFileSync(join(work, folder, name, file), "utf8")]))
  expect(texts("captures")).toEqual({ [ours]: captureFile(root, "ours"), [theirs]: captureFile(root, "theirs") })
  expect(texts("git", "HEAD")).toEqual({ [gitName(root)]: "ours", [`${gitName(root)}.joined-1`]: "theirs" })
  expect(fs.existsSync(join(former, "cloud-agents"))).toBeFalse()
}

/** A project in its entry with the chat `ours`, and a second store in its
 *  folder that a container made, which had the project at `/work/proj`. The
 *  second one has a chat of its own, an equal copy of `ours`, or a longer one. */
async function projectWithSecondStore(second: "own chat" | "equal" | "longer") {
  const project = machine(temporaryDirectory("flywheel-join-"))
  project.choose()
  const directories = await project.open()
  const ours = await addChat(directories, "ours", project.root)
  const { former } = project
  const store = join(former, "flywheel.sqlite")
  let theirs: string | undefined
  if (second === "own chat") {
    const container = machine(temporaryDirectory("flywheel-join-container-"), { earlierRelease: false })
    theirs = await addChat(accountProjectDirectories(accountAt(container.userDataRoot), container.root), "theirs", container.root)
    readStore(container.former, (db) => {
      const place = (folder: string) => folder.replace(container.root, "/work/proj").replaceAll("\\", "/")
      db.query("update project_root set root = ?, data = ?").run(place(container.root), place(container.former))
      db.query("update event set payload = json_set(payload, '$.executionCwd', ?) where type = 'session.created'").run("/work/proj/.flywheel/sessions")
      db.exec("insert into in_flight (session_id, kind, key, payload) select session_id, 'test.cell', 'k', '{}' from event where type = 'session.created'")
      db.exec("insert into tool_content (session_id, sha256, content, bytes) select session_id, 'digest', 'text', 4 from event where type = 'session.created'")
      db.exec("insert into shared_content (id, sha256, content) values (7, 'both', 'in both'), (8, 'theirs', 'only theirs'), (9, 'unnamed', 'of no chat')")
      db.exec("insert into shared_content_use (session_id, content_id) select session_id, shared_content.id from event, shared_content where type = 'session.created' and shared_content.id in (7, 8)")
      db.exec("pragma journal_mode = delete")
    })
    readStore(project.entry(), (db) => { db.exec("insert into shared_content (id, sha256, content) values (1, 'both', 'in both'), (7, 'other', 'ours')") })
    write(join(container.former, "sessions", theirs, "owner.pid"), String(process.pid))
    write(join(container.former, "project-serving.open"), `{"lane":"installed"}`)
    fs.cpSync(container.former, former, { recursive: true })
  } else {
    readStore(project.entry(), (db) => { db.exec("pragma wal_checkpoint(truncate); pragma journal_mode = delete") })
    fs.mkdirSync(former)
    fs.copyFileSync(join(project.entry(), "flywheel.sqlite"), store)
    if (second === "longer") addNote(former, ours, "in the container")
  }
  return { ...project, ours, theirs: theirs ?? "" }
}

function expectJoined({ former, root, ours, theirs, ...project }: Awaited<ReturnType<typeof projectWithSecondStore>>): void {
  const entry = project.entry()
  expect(chatsOf(entry)).toEqual({ [ours]: root, [theirs]: join(entry, "sessions") })
  expect(notesOf(entry, theirs)).toEqual(["theirs"])
  expect(fs.readFileSync(join(entry, "sessions", theirs, "scratch", "note.txt"), "utf8")).toBe("theirs")
  expect(fs.existsSync(join(entry, "sessions", theirs, "owner.pid"))).toBeFalse()
  readStore(entry, (db) => {
    expect(db.query("select kind, key from in_flight where session_id = ?").all(theirs)).toEqual([{ kind: "test.cell", key: "k" }])
    expect(db.query("select sha256, content from tool_content where session_id = ?").all(theirs)).toEqual([{ sha256: "digest", content: "text" }])
    expect(db.query("select sha256, content from shared_content join shared_content_use on id = content_id where session_id = ? order by sha256").all(theirs))
      .toEqual([{ sha256: "both", content: "in both" }, { sha256: "theirs", content: "only theirs" }])
    expect(db.query("select 1 from shared_content where sha256 = 'unnamed'").all()).toEqual([])
  })
  expect(stubIn(projectStateDir(root))).toMatchObject({ entry })
  expect(fs.readdirSync(former).filter((name) => name.endsWith(".sqlite"))).toEqual(["flywheel.sqlite"])
  expect(fs.existsSync(join(former, "sessions"))).toBeFalse()
}

describe("a second store in the folder of a project whose data is in its entry", () => {
  it("joins with everything that its chats need, in the folders of this system", async () => {
    const project = await projectWithSecondStore("own chat")
    await project.open()
    expectJoined(project)
    expect(fs.existsSync(join(project.entry(), "project-serving.open"))).toBeTrue()
    expect(epochOf(project.entry())).toBe(2)
  })

  it("leaves a chat in a folder that no session has, because that folder stays where it is", async () => {
    const project = await projectWithSecondStore("own chat")
    readStore(project.former, (db) => { db.exec("update event set payload = json_set(payload, '$.executionCwd', '/work/proj/.flywheel/worktrees/side') where type = 'session.created'") })
    const side = join(project.former, "worktrees", "side")
    write(join(side, "app.ts"), "side")
    await project.open()
    expect(chatsOf(project.entry())).toMatchObject({ [project.theirs]: side })
    expect(fs.existsSync(join(side, "app.ts"))).toBeTrue()
  })

  it.each(["fold", "histories", "files", "stub", "done"])("joins once also after a cut before the step %s", async (name) => {
    const project = await projectWithSecondStore("own chat")
    const store = fs.readFileSync(join(project.former, "flywheel.sqlite"))
    await expect(project.settle({ step: cutAt(name) })).rejects.toBeInstanceOf(Cut)
    // Its store goes only once its chats are in the entry.
    if (name !== "done") expect(fs.readFileSync(join(project.former, "flywheel.sqlite")).equals(store)).toBeTrue()
    await project.open()
    expectJoined(project)
  })

  it.each(["nothing", "histories", "files", "module files", "stub"])("brings the work of cloud agents that did not land, beside that of the entry (cut before %s)", async (name) => {
    const project = await projectWithSecondStore("own chat")
    addCloudWork(project)
    if (name !== "nothing") await expect(project.settle({ step: cutAt(name) })).rejects.toBeInstanceOf(Cut)
    await project.open()
    expectCloudWork(project)
  })

  it("leaves the files that Git tracks where they are, and a tracked session file is copied", async () => {
    const project = await projectWithSecondStore("own chat")
    addCloudWork(project)
    const { former, theirs } = project
    const tracked = [["sessions", theirs, "scratch", "note.txt"], ["workflows", "review", "workflow.ts"], ["cloud-agents", "captures", theirs], ["cloud-agents", "git", gitName("/work/proj"), "HEAD"], ["session-summary.sqlite"], ["flywheel.sqlite.stub"]].map((names) => join(...names))
    for (const file of tracked) if (!fs.existsSync(join(former, file))) write(join(former, file), "of the repository")
    project.track(...tracked.map((file) => `.flywheel/${file.replaceAll("\\", "/")}`))
    const before = tracked.map((file) => fs.readFileSync(join(former, file), "utf8"))

    await project.open()

    const entry = project.entry()
    expect(tracked.map((file) => fs.readFileSync(join(former, file), "utf8"))).toEqual(before)
    expect(fs.readFileSync(join(entry, "sessions", theirs, "scratch", "note.txt"), "utf8")).toBe("theirs")
    // A repository brings no work of an agent.
    expect(fs.readdirSync(join(entry, "cloud-agents", "captures"))).toEqual([project.ours])
    expect(fs.readdirSync(join(entry, "cloud-agents", "git"))).toEqual([gitName(project.root)])
  })

  it.each(["cloud-agents", join("cloud-agents", "captures"), join("cloud-agents", "git"), "sessions"])("takes nothing from what a link at %s names", async (path) => {
    const project = await projectWithSecondStore("own chat")
    const outside = join(project.top, "outside")
    const files = [join("captures", "note"), join(gitName("/work/proj"), "HEAD"), "note", join(project.theirs, "owner.pid")]
    for (const file of files) write(join(outside, file), "of somebody else")
    fs.rmSync(join(project.former, path), { recursive: true, force: true })
    fs.mkdirSync(join(project.former, path, ".."), { recursive: true })
    fs.symlinkSync(outside, join(project.former, path), "junction")

    await project.open()

    for (const file of files) expect(fs.readFileSync(join(outside, file), "utf8")).toBe("of somebody else")
    expect(fs.readdirSync(project.entry(), { recursive: true }).map(String).filter((name) => /note$|HEAD$/.test(name))).toEqual([])
    expect(stubIn(projectStateDir(project.root))).toBeDefined()
  })

  it("keeps both captures of one session that a cut or another Flywheel left in both places, unless they are equal", async () => {
    const project = await projectWithSecondStore("own chat")
    addCloudWork(project)
    const captures = (stateDir: string) => join(stateDir, "cloud-agents", "captures")
    const entry = project.entry()
    for (const [name, ours] of [["same", "theirs"], ["other", "ours"]] as const) {
      write(join(captures(entry), name), captureFile("/work/proj", ours))
      write(join(captures(project.former), name), captureFile("/work/proj", "theirs"))
    }
    await project.open()
    expect(fs.readFileSync(join(captures(entry), "other"), "utf8")).toBe(captureFile("/work/proj", "ours"))
    expect(fs.readdirSync(captures(project.former))).toEqual(["other"])
    expect(fs.readFileSync(join(captures(project.former), "other"), "utf8")).toBe(captureFile("/work/proj", "theirs"))
  })

  it("leaves the work of an agent that the entry has in another version where it is", async () => {
    const project = await projectWithSecondStore("equal")
    const { former, root, ours } = project
    const entry = project.entry()
    for (const [stateDir, directory, owner, losses] of [[entry, root, HERE, 0], [former, "/work/proj", CONTAINER, 1]] as const) {
      putCell(stateDir, ours, "cloud-machine.agent", agentCell(directory, owner, losses))
      write(join(stateDir, "cloud-agents", "captures", ours), captureFile(directory, owner.installation))
    }
    await project.open()
    expect(fs.readFileSync(join(entry, "cloud-agents", "captures", ours), "utf8")).toBe(captureFile(root, "here"))
    expect(fs.readFileSync(join(former, "cloud-agents", "captures", ours), "utf8")).toBe(captureFile("/work/proj", "container"))
  })

  it("joins after a move that was cut before it brought the files, and leaves none of the first store's files behind", async () => {
    const project = machine(temporaryDirectory("flywheel-join-cut-"))
    const ours = await project.addFormerChat("ours")
    write(join(project.former, "skills", "deploy", "SKILL.md"), "deploy")
    write(join(project.former, "cloud-agents", "captures", ours), captureFile(project.root, "ours"))
    project.choose()
    await expect(project.settle({ step: cutAt("settings") })).rejects.toBeInstanceOf(Cut)
    // A container found the stub and started a store of its own over it.
    const container = machine(temporaryDirectory("flywheel-join-container-"), { earlierRelease: false })
    const theirs = await addChat(accountProjectDirectories(accountAt(container.userDataRoot), container.root), "theirs", container.root)
    readStore(container.former, (db) => { db.exec("pragma wal_checkpoint(truncate); pragma journal_mode = delete") })
    fs.copyFileSync(join(container.former, "flywheel.sqlite"), join(project.former, "flywheel.sqlite"))
    fs.cpSync(join(container.former, "sessions"), join(project.former, "sessions"), { recursive: true })
    // An agent of the first store, whose capture must not be in the entry before its session joins.
    await expect(project.settle({ step: cutAt("histories") })).rejects.toBeInstanceOf(Cut)
    expect(fs.existsSync(join(project.entry(), "cloud-agents"))).toBeFalse()

    await project.open()

    const entry = project.entry()
    expect(chatsOf(entry)).toEqual({ [ours]: project.root, [theirs]: project.root })
    for (const [id, name] of [[ours, "ours"], [theirs, "theirs"]] as const) expect(fs.readFileSync(join(entry, "sessions", id, "scratch", "note.txt"), "utf8")).toBe(name)
    expect(fs.readFileSync(join(entry, "skills", "deploy", "SKILL.md"), "utf8")).toBe("deploy")
    expect(fs.readFileSync(join(entry, "cloud-agents", "captures", ours), "utf8")).toBe(captureFile(project.root, "ours"))
    expect(stubIn(projectStateDir(project.root))).toMatchObject({ entry })
  })

  it("raises the version of the entry's store first when its own rows can be compressed, and brings them as they are", async () => {
    const project = await projectWithSecondStore("own chat")
    const frame = Bun.zstdCompressSync(Buffer.from("text"))
    readStore(project.former, (db) => {
      db.exec("pragma user_version = 3")
      db.query("update tool_content set content = ?").run(frame)
    })
    await project.open()
    expect(epochOf(project.entry())).toBe(3)
    readStore(project.entry(), (db) => {
      const row = db.query<{ content: Uint8Array }, [string]>("select content from tool_content where session_id = ?").get(project.theirs)
      expect(Buffer.from(row?.content ?? []).equals(frame)).toBeTrue()
    })
  })

  it("waits whole when only its log states the version of a newer release", async () => {
    const project = await projectWithSecondStore("own chat")
    raiseVersionInLog(project.former)

    await project.open()

    expect(Object.keys(chatsOf(project.entry()))).toEqual([project.ours])
    expect(epochOf(project.entry())).toBe(2)
    expect(epochOf(project.former)).toBe(5)
    expect(Object.keys(chatsOf(project.former))).toEqual([project.theirs])
    expect(fs.existsSync(join(project.former, "sessions", project.theirs))).toBeTrue()
  })

  it("adds nothing when it has the same chat, and stays beside the stub when it has more of it", async () => {
    const equal = await projectWithSecondStore("equal")
    await equal.open()
    expect(notesOf(equal.entry(), equal.ours)).toEqual(["ours"])
    expect(fs.readdirSync(equal.former).filter((name) => name.includes("kept"))).toEqual([])

    const longer = await projectWithSecondStore("longer")
    await expect(longer.settle({ step: cutAt("stub") })).rejects.toBeInstanceOf(Cut)
    await longer.open()
    expect(notesOf(longer.entry(), longer.ours)).toEqual(["ours"])
    const kept = fs.readdirSync(longer.former).filter((name) => /^flywheel-kept-\d{8}T\d{6}Z\.sqlite$/.test(name))
    expect(kept).toHaveLength(1)
    fs.renameSync(join(longer.former, kept[0]!), join(longer.top, "flywheel.sqlite"))
    expect(notesOf(longer.top, longer.ours)).toEqual(["ours", "in the container"])
  })

  it("joins a store that a cut start left without a table of the chats", async () => {
    const project = await projectWithSecondStore("equal")
    const store = join(project.former, "flywheel.sqlite")
    fs.rmSync(store)
    const db = new Database(store)
    db.exec("pragma user_version = 4; create table earlier_chats as select '/gone' as entry, 'mac' as computer")
    db.close()

    const directories = await project.open()

    expect<string>(directories.stateDir).toBe(project.entry())
    expect(Object.keys(chatsOf(project.entry()))).toEqual([project.ours])
    expect(epochOf(project.entry())).toBe(2)
    expect(stubIn(projectStateDir(project.root))).toMatchObject({ entry: project.entry() })
  })

  it("has joined the chats also while a program holds the second store, whose stub comes at a later open", async () => {
    const project = await projectWithSecondStore("own chat")
    {
      const { renameSync } = fs
      using _held = spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (String(from).endsWith(".stub")) throw Object.assign(new Error("operation not permitted"), { code: "EPERM" })
        renameSync(from, to)
      })
      for (let open = 0; open < 2; open += 1) {
        expect<string>((await project.open()).stateDir).toBe(project.entry())
        expect(Object.keys(chatsOf(project.entry())).toSorted()).toEqual([project.ours, project.theirs].toSorted())
      }
    }
    await project.open()
    expectJoined(project)
  })
  it("waits while another system may have it open, and the log says how many chats wait", async () => {
    const project = await projectWithSecondStore("own chat")
    write(join(project.former, "project-generation.lock.shared.container"), JSON.stringify({ pid: 1, owner: "container", v: 1, start: "1", system: "other-system" }))
    const before = fs.readFileSync(join(project.former, "flywheel.sqlite"))
    using info = spyOn(Log.create({ service: "project-place" }), "info")

    const directories = await project.open()

    expect<string>(directories.stateDir).toBe(project.entry())
    expect(Object.keys(chatsOf(project.entry()))).toEqual([project.ours])
    expect(fs.readFileSync(join(project.former, "flywheel.sqlite")).equals(before)).toBeTrue()
    expect(info.mock.calls.map(([, fields]) => fields)).toEqual([expect.objectContaining({ work: "join", waiting: 1 })])
    fs.rmSync(join(project.former, "project-generation.lock.shared.container"))
    await project.open()
    expectJoined(project)
  })
})
