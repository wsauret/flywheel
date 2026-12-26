import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { landingHarness } from "./_landing-harness.js"

/** Landings of work whose files a rule of the project or of the machine ignores. */

setDefaultTimeout(60_000)
const project = landingHarness()

describe("ignored files", () => {
  test("obeys every source of ignore rules on both sides, and still lands an ignored file that Git tracks", async () => {
    const home = await project({ setup: files => {
      files.write(".gitignore", "build/\ntracked.log\n!.flywheel/\n")
      files.write(".flywheel/state", "state\n")
      writeFileSync(join(files.root, "..", "global-ignore"), "*.global\n")
    } })
    home.write("tracked.log", "tracked\n")
    await home.git("add", "--force", "tracked.log")
    writeFileSync(home.at(".git/info/exclude"), "*.local\n")
    for (const name of ["build/out", "x.global", "x.local"]) home.write(name, "project\n")
    const agent = await home.machine("a")
    expect([...agent.snapshot().keys()].sort()).toEqual([".gitignore", "lines.txt", "tracked.log"])

    for (const name of ["build/out", "y.global", "y.local", ".flywheel/state"]) agent.write(name, "agent\n")
    agent.write("tracked.log", "agent\n")
    agent.write("seen.txt", "agent\n")
    const landing = await agent.land()
    expect([...landing.published].sort()).toEqual(["seen.txt", "tracked.log"])
    expect(home.text("tracked.log")).toBe("agent\n")
    expect(home.text("build/out")).toBe("project\n")
    expect(home.text(".flywheel/state")).toBe("state\n")
    expect(home.exists("y.global") || home.exists("y.local")).toBe(false)
  })

  test("leaves out by name a file that only the project ignores, and again when the agent changes it later", async () => {
    const home = await project()
    const agent = await home.machine("a")
    agent.write("notes.tmp", "agent\n")
    agent.write("seen.txt", "agent\n")
    home.write(".gitignore", "*.tmp\n")
    expect(await agent.land()).toMatchObject({ kind: "landed", published: ["seen.txt"], left: [{ path: "notes.tmp", reason: "ignored" }] })
    agent.write("notes.tmp", "changed\n")
    expect(await agent.land()).toMatchObject({ kind: "landed", published: [], left: [{ path: "notes.tmp", reason: "ignored" }] })
    expect(home.exists("notes.tmp")).toBe(false)
  })

  test("never overwrites a file that the project ignores and the agent no longer does", async () => {
    const home = await project({ setup: files => { files.write(".gitignore", "secret\n") } })
    home.write("secret", "person\n")
    const agent = await home.machine("a")
    agent.write(".gitignore", "")
    agent.write("secret", "agent\n")
    expect(await agent.land()).toMatchObject({ kind: "failed", files: ["secret"], published: [] })
    expect(home.text("secret")).toBe("person\n")
  })

  test("a tracked file that the project ignores and deleted conflicts with a change of the agent, until Git no longer tracks it", async () => {
    const home = await project({ setup: files => { files.write(".gitignore", "dist/\n") } })
    home.write("dist/out.js", "built\n")
    await home.git("add", "--force", "dist/out.js")
    const agent = await home.machine("a")
    agent.write("dist/out.js", "agent\n")
    home.remove("dist")
    expect(await agent.land()).toMatchObject({ kind: "conflict", conflicts: [{ path: "dist/out.js", kind: "deleted_in_project" }], published: [] })
    await home.git("rm", "-q", "--cached", "dist/out.js")
    expect(await agent.land()).toMatchObject({ kind: "landed", published: [], left: [{ path: "dist/out.js", reason: "ignored" }] })
  })

  test("nothing in a nested repository comes back", async () => {
    const home = await project()
    home.write("nested/inside.txt", "person\n")
    await home.git("init", "-q", "nested")
    await home.git("-C", "nested", "add", "--all")
    await home.git("-C", "nested", "commit", "-qm", "nested")
    home.write("empty-nested/inside.txt", "person\n")
    await home.git("init", "-q", "empty-nested")
    const capture = await home.capture("a")
    expect(capture.unread).toEqual(["empty-nested/"])
    const agent = await home.machine("a", capture)
    // The machine got an empty directory. The agent removes it and makes one with files of its own.
    agent.remove("nested")
    await agent.capture()
    const inside = ["nested/inside.txt", "empty-nested/inside.txt", "empty-nested/new.txt"]
    for (const path of [...inside, "seen.txt"]) agent.write(path, "agent\n")
    const landing = await agent.land()
    expect(landing).toMatchObject({ kind: "landed", published: ["seen.txt"] })
    for (const path of inside) expect(landing.kind === "landed" && landing.left).toContainEqual({ path, reason: "nested_repository" })
    expect([home.text("nested/inside.txt"), home.text("empty-nested/inside.txt"), home.exists("empty-nested/new.txt")]).toEqual(["person\n", "person\n", false])
  })
})
