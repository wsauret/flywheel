import { describe, expect, it } from "bun:test"
import { chmodSync, mkdirSync, realpathSync, symlinkSync, truncateSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { projectEntryDir, projectStateDir, stateInEntry } from "../../../../../../src/infra/platform/files/project-state-directory.js"
import { createMachineCalls } from "../../../../../../src/orchestration/modules/cloud-agents/connection/machine-calls.js"
import { createMachineFiles, FileNotSent } from "../../../../../../src/orchestration/modules/cloud-agents/connection/machine-files.js"
import { createMachinePaths } from "../../../../../../src/orchestration/modules/cloud-agents/connection/machine-paths.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"

const directory = temporaryDirectories()

function setup(answer: { readonly value: { readonly kept: boolean } | { readonly found: string; readonly size: number }; readonly bytes?: Uint8Array<ArrayBuffer> } = { value: { kept: false } }, { moved = false } = {}) {
  const base = realpathSync(directory("cloud-files-"))
  const projectRoot = join(base, "project")
  const stateDir = moved ? stateInEntry(projectEntryDir(join(base, ".flywheel"), "project-1a2b3c4d")) : projectStateDir(projectRoot)
  const scratchDir = join(stateDir, "sessions", "s1", "scratch")
  const skill = join(base, "skills", "review")
  const treeSkill = join(projectRoot, ".agents", "skills", "deploy")
  const storeSkill = join(stateDir, "skills", "audit")
  for (const folder of [scratchDir, join(projectRoot, "src"), join(stateDir, "agent-outputs", "s1"), join(skill, "scripts"), treeSkill, storeSkill]) mkdirSync(folder, { recursive: true })
  const paths = createMachinePaths([projectRoot, skill])
  /** The files that arrived, by their paths on this computer. */
  const sent: { readonly path: string; readonly text: string; readonly executable: boolean }[] = []
  const calls = createMachineCalls({ connected: () => true, send: (message, bytes = new Uint8Array(0)) => {
    if (message.kind !== "request") throw new Error("a file crosses with a request")
    if (message.request.kind === "put") {
      const { path, executable } = message.request
      sent.push({ path: paths.toHome(path), text: Buffer.from(bytes).toString(), executable })
    }
    queueMicrotask(() => { calls.receive({ kind: "answer", id: message.id, value: answer.value }, answer.bytes ?? new Uint8Array(0)) })
  } })
  const files = createMachineFiles({ ask: calls.ask, paths, stateDir, workTree: projectRoot, skillPackages: [skill, treeSkill, storeSkill] })
  return { base, projectRoot, scratchDir, skill, treeSkill, storeSkill, sent, files, context: { executionCwd: projectRoot, projectRoot, scratchDir } }
}

describe("the files that a call on a cloud machine names", () => {
  it("go there in the version of that moment, and once for each version", async () => {
    const { scratchDir, projectRoot, files, sent } = setup()
    const notes = join(scratchDir, "notes.md")
    writeFileSync(notes, "first")
    await files.sendNamed(`cat ${notes} | wc -l`, projectRoot)
    await files.sendNamed(`cat .flywheel/sessions/s1/scratch/notes.md`, projectRoot)
    writeFileSync(notes, "second version")
    await files.send([notes])
    expect(sent.map(({ path, text }) => [path, text])).toEqual([[notes, "first"], [notes, "second version"]])
  })

  it("take the package of a skill along, with the mode of its programs", async () => {
    const { skill, files, sent } = setup()
    writeFileSync(join(skill, "SKILL.md"), "how")
    writeFileSync(join(skill, "scripts", "run.sh"), "#!/bin/sh")
    if (process.platform !== "win32") chmodSync(join(skill, "scripts", "run.sh"), 0o755)
    await files.send([join(skill, "SKILL.md")])
    expect(sent.map(({ path, executable }) => [path, executable]).toSorted()).toEqual([[join(skill, "SKILL.md"), false], [join(skill, "scripts", "run.sh"), true]])
  })

  it("never go there from any other folder, whatever a call names", async () => {
    const { base, projectRoot, files, sent, context } = setup()
    const secret = join(base, "credentials")
    writeFileSync(secret, "key")
    expect(await files.locate(secret, context)).toEqual({ path: secret, place: "computer" })
    await files.send([secret, join(projectRoot, "src")])
    await files.sendNamed(`cat ${secret} ~/.aws/credentials ${projectRoot}/.flywheel/flywheel.sqlite`, projectRoot)
    expect(sent).toEqual([])
  })

  it("are refused when a link leads out of the folder", async () => {
    const { base, scratchDir, files, sent } = setup()
    writeFileSync(join(base, "credentials"), "key")
    symlinkSync(join(base, "credentials"), join(scratchDir, "link"))
    await expect(files.send([join(scratchDir, "link")])).rejects.toBeInstanceOf(FileNotSent)
    expect(sent).toEqual([])
  })

  it("leave the environment files of a skill here at every depth, and the agent hears of it", async () => {
    const { skill, projectRoot, files, sent } = setup()
    mkdirSync(join(skill, "nested"))
    for (const name of ["SKILL.md", ".env", ".env.local", join("nested", ".env"), join("nested", "environment.md")]) writeFileSync(join(skill, name), "")
    symlinkSync(join(skill, ".env"), join(skill, "settings"))
    const notice = [expect.stringContaining(".env")]
    expect(await files.sendNamed(`cat ${join(skill, "SKILL.md")}`, projectRoot)).toEqual(notice)
    expect(await files.send([join(skill, ".env")])).toEqual(notice)
    expect(sent.map(({ path }) => path).toSorted()).toEqual([join(skill, "SKILL.md"), join(skill, "nested", "environment.md")])
  })

  it("follow a link of a skill only inside its package", async () => {
    const { base, skill, files, sent } = setup()
    const shared = join(base, "shared")
    mkdirSync(shared)
    writeFileSync(join(shared, "secret.txt"), "key")
    writeFileSync(join(skill, "SKILL.md"), "how")
    writeFileSync(join(skill, "scripts", "run.sh"), "run")
    symlinkSync(shared, join(skill, "shared"), "junction")
    symlinkSync(join(skill, "scripts"), join(skill, "tools"), "junction")
    symlinkSync(skill, join(skill, "scripts", "self"), "junction")
    expect(await files.send([join(skill, "SKILL.md")])).toEqual([])
    const arrived = ["SKILL.md", join("scripts", "run.sh"), join("tools", "run.sh")].map((name) => join(skill, name))
    expect(sent.map(({ path }) => path).toSorted()).toEqual(arrived)
    await expect(files.send([join(skill, "shared", "secret.txt")])).rejects.toBeInstanceOf(FileNotSent)
    expect(sent).toHaveLength(arrived.length)
  })

  it("send nothing of a call when the package of a skill is over a limit, and the refusal names both", async () => {
    const { skill, scratchDir, files, sent } = setup()
    const notes = join(scratchDir, "notes.md")
    writeFileSync(notes, "")
    writeFileSync(join(skill, "SKILL.md"), "how")
    writeFileSync(join(skill, "data.bin"), "")
    truncateSync(join(skill, "data.bin"), 50 * 1024 * 1024)
    await expect(files.send([notes, join(skill, "SKILL.md")])).rejects.toThrow(/1000 files or 50 MB/)
    truncateSync(join(skill, "data.bin"), 0)
    for (let index = 0; index < 999; index += 1) writeFileSync(join(skill, "scripts", `${index}`), "")
    await expect(files.send([notes, join(skill, "SKILL.md")])).rejects.toBeInstanceOf(FileNotSent)
    expect(sent).toEqual([])
  })

  it("are not the files of a session folder that a call names, and the agent hears of it", async () => {
    const { projectRoot, scratchDir, files, sent } = setup()
    writeFileSync(join(scratchDir, "notes.md"), "")
    expect(await files.send([scratchDir])).toEqual([expect.stringContaining(scratchDir)])
    expect(await files.sendNamed("ls .flywheel/sessions/ .flywheel/agent-outputs", projectRoot)).toHaveLength(2)
    expect(sent).toEqual([])
  })

  it("are refused over the size limit, which the refusal names", async () => {
    const { scratchDir, files, sent } = setup()
    const large = join(scratchDir, "dump.bin")
    writeFileSync(large, "")
    truncateSync(large, 50 * 1024 * 1024 + 1)
    await expect(files.send([large])).rejects.toThrow("at most 50 MB")
    await expect(files.save("/x", new Uint8Array(50 * 1024 * 1024 + 1))).rejects.toThrow("at most 50 MB")
    expect(sent).toEqual([])
  })

  it("mean the file of the machine inside the work tree, also when it exists only there or only here", async () => {
    const { projectRoot, files, context } = setup()
    writeFileSync(join(projectRoot, "src", "a.ts"), "")
    for (const path of ["src/a.ts", "src/not-here.ts", join(projectRoot, "src", "a.ts"), "../project/src/a.ts"]) expect((await files.locate(path, context)).place).toBe("machine")
    expect((await files.locate("/no/such/file", context)).place).toBe("machine")
  })

  it("mean the machine's own files for a skill package in the work tree, also when it is over a limit", async () => {
    const { projectRoot, treeSkill, files, sent, context } = setup()
    const guide = join(treeSkill, "SKILL.md")
    writeFileSync(guide, "how")
    writeFileSync(join(treeSkill, "data.bin"), "")
    truncateSync(join(treeSkill, "data.bin"), 50 * 1024 * 1024)
    for (const path of [guide, ".agents/skills/deploy/SKILL.md"]) expect(await files.locate(path, context)).toEqual({ path: guide, place: "machine" })
    expect(await files.send([guide])).toEqual([])
    expect(await files.sendNamed(`cat ${guide}`, projectRoot)).toEqual([])
    expect(sent).toEqual([])
  })

  it("take along a skill package of the project's Flywheel folder, which the machine does not have", async () => {
    const { projectRoot, storeSkill, files, sent, context } = setup()
    const guide = join(storeSkill, "SKILL.md")
    writeFileSync(guide, "how")
    writeFileSync(join(storeSkill, "run.sh"), "run")
    expect(await files.locate(".flywheel/skills/audit/SKILL.md", context)).toEqual({ path: guide, place: "sent" })
    await files.sendNamed(`cat ${guide}`, projectRoot)
    expect(sent.map(({ path }) => path).toSorted()).toEqual([guide, join(storeSkill, "run.sh")])
  })

  it("are never the session's own for a relative path that does not start with the scratch folder", async () => {
    const { projectRoot, scratchDir, files, context } = setup()
    writeFileSync(join(scratchDir, "..", "owner.pid"), "1")
    for (const path of [".", "./", "", "src/.."]) expect(await files.locate(path, context)).toEqual({ path: projectRoot, place: "machine" })
    for (const path of ["owner.pid", "scratch/../owner.pid"]) expect(await files.locate(path, context)).toEqual({ path: join(projectRoot, "owner.pid"), place: "machine" })
  })

  it("are the project's before the session's when both have the scratch path", async () => {
    const { projectRoot, scratchDir, files, context } = setup()
    mkdirSync(join(projectRoot, "scratch"))
    for (const path of [join(projectRoot, "scratch", "both.md"), join(scratchDir, "both.md"), join(scratchDir, "plan.md")]) writeFileSync(path, "")
    for (const path of ["scratch", "scratch/both.md"]) expect(await files.locate(path, context)).toEqual({ path: join(projectRoot, path), place: "machine" })
    expect(await files.locate("scratch/plan.md", context)).toEqual({ path: join(scratchDir, "plan.md"), place: "sent" })
  })

  it("read a session path and a home path as this computer reads them", async () => {
    const { scratchDir, files, context } = setup()
    writeFileSync(join(scratchDir, "plan.md"), "")
    expect(await files.locate("scratch/plan.md", context)).toEqual({ path: join(scratchDir, "plan.md"), place: "sent" })
    expect((await files.locate("~/x-not-there", context)).path).toBe(join(homedir(), "x-not-there"))
  })

  it("are the ones in the data folder of a moved project for a path in its former folder", async () => {
    const { projectRoot, scratchDir, files, context } = setup(undefined, { moved: true })
    const notes = join(scratchDir, "notes.md")
    writeFileSync(notes, "")
    const old = join(".flywheel", "sessions", "s1", "scratch", "notes.md")
    for (const path of [old, join(projectRoot, old)]) expect(await files.locate(path, context)).toEqual({ path: notes, place: "sent" })
    // The machine reads a path that the entry has for itself as this computer does.
    expect(await files.locate(".flywheel/settings.toml", context)).toEqual({ path: join(scratchDir, "..", "..", "..", "kept-files", "settings.toml"), place: "machine" })
    mkdirSync(join(projectRoot, ".flywheel", "workflows"), { recursive: true })
    expect(await files.locate(".flywheel/workflows", context)).toEqual({ path: join(projectRoot, ".flywheel", "workflows"), place: "machine" })
  })

  it("are found in the spelling that the tools of this computer find", async () => {
    const { base, projectRoot, scratchDir, files, context } = setup()
    const picture = join(base, "Screenshot 9.41\u202fAM.png")
    const plan = join(scratchDir, "my plan.md")
    writeFileSync(picture, "")
    writeFileSync(plan, "")
    writeFileSync(join(projectRoot, "src", "a\u202fb.ts"), "")
    expect(await files.locate(join(base, "Screenshot 9.41 AM.png"), context)).toEqual({ path: picture, place: "computer" })
    expect(await files.locate(join(base, "Screenshot\\ 9.41\\ AM.png"), context)).toEqual({ path: picture, place: "computer" })
    expect(await files.locate(join(scratchDir, "my\\ plan.md"), context)).toEqual({ path: plan, place: "sent" })
    expect(await files.locate("scratch/my\\ plan.md", context)).toEqual({ path: plan, place: "sent" })
    // In the work tree the names of the machine count.
    expect(await files.locate("src/a b.ts", context)).toEqual({ path: join(projectRoot, "src", "a b.ts"), place: "machine" })
  })

  it("come back with no more bytes than the call asked for and the machine stated", async () => {
    const read = (size: number, sentBytes: number) => setup({ value: { found: "file", size }, bytes: new Uint8Array(sentBytes) }).files.read("/work/a", 10)
    await expect(read(1, 1000)).rejects.toThrow("more bytes")
    await expect(read(1000, 11)).rejects.toThrow("more bytes")
    expect((await read(1000, 10)).size).toBe(1000)
    // A file can shrink while the machine reads it.
    expect((await read(8, 3)).bytes).toHaveLength(3)
    const { files } = setup({ value: { found: "file", size: 8 }, bytes: new Uint8Array(3) })
    await expect(files.command.input("a", 10)).rejects.toThrow("did not arrive whole")
  })
})
