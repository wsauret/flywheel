import { afterAll, beforeAll, describe, expect, mock, setDefaultTimeout, spyOn, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { createCliLauncher } from "../../../../../../../src/cli/account-service/runtime-launch.js"
import { Log } from "../../../../../../../src/infra/diagnostics/log.js"
import { ownedCommandRunner, type OwnedCommandRunner } from "../../../../../../../src/infra/owned-command.js"
import { prepareMachineStart } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/files/machine-start.js"
import { createMachineWork, firstWorkState, type WorkState } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/files/machine-work.js"
import { MachineLost } from "../../../../../../../src/orchestration/modules/cloud-agents/connection/machine-connection.js"
import type { MachineScratch } from "../../../../../../../src/orchestration/modules/cloud-agents/connection/machine-scratch.js"
import type { ToolHostBundle } from "../../../../../../../src/orchestration/modules/cloud-agents/connection/tool-host-bundle.js"
import { CLOUD_BASE, createImageArchive, recipeOf } from "../../../../../../../src/orchestration/modules/cloud-agents/image/image-archive.js"
import { createConflictTurns } from "../../../../../../../src/orchestration/modules/cloud-agents/landing/conflict-turns.js"
import type { LandingRecordTarget } from "../../../../../../../src/orchestration/modules/cloud-agents/landing/landing-record.js"
import { startFilesOf } from "../../../../../../../src/orchestration/modules/cloud-agents/landing/start-files.js"
import type { Capture } from "../../../../../../../src/orchestration/modules/cloud-agents/landing/work-landings.js"
import { changedScratch } from "../../../../../../../src/orchestration/modules/cloud-agents/tool-host/files/host-scratch.js"
import { createHostWork, type HostWork } from "../../../../../../../src/orchestration/modules/cloud-agents/tool-host/files/host-work.js"
import { WorkRepository } from "../../../../../../../src/orchestration/modules/cloud-agents/tool-host/files/work-repository.js"
import { temporaryDirectories } from "../../../../../../helpers/directories.js"
import { landingHarness, withLine } from "../../landing/_landing-harness.js"

/** The files of an agent on a machine, with real Git and real landings. The machine is a second directory here, and its
 *  tool host is called without a connection. A machine runs Linux, so none of this runs on Windows. */

setDefaultTimeout(60_000)
const project = landingHarness()
type Project = Awaited<ReturnType<typeof project>>
const directory = temporaryDirectories()
let launcher: Awaited<ReturnType<typeof createCliLauncher>>
let run: OwnedCommandRunner
beforeAll(async () => {
  launcher = await createCliLauncher()
  run = ownedCommandRunner(launcher.scope)
})
afterAll(async () => { await launcher.dispose() })

const SETUP = "#!/usr/bin/env bash\nset -eu\nmkdir -p node_modules\necho run >> node_modules/runs\necho made > made.txt\necho touched >> lines.txt\n"

/** One machine, from an image of `capture`. */
async function machineOf(home: Project, image: Capture, hostRun: OwnedCommandRunner = run) {
  const top = directory("cloud-machine-files-")
  const host = createHostWork({ home: top, run: hostRun, path: () => process.env.PATH, setupRan: async () => {} })
  const at = (name: string): string => join(top, "trees", name)
  const packs = join(top, "packs")
  mkdirSync(packs)
  await home.landings.packInto(packs, image.directory, image.commit)
  const built = await host.start(startFilesOf(image, { workTree: at("project"), runsSetup: true }), { directory: packs })
  const sh = async (script: string, tree = at("project")): Promise<string> => {
    const result = await run(["bash", "-euc", script], { cwd: tree, timeoutMs: 60_000, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "agent", GIT_AUTHOR_EMAIL: "agent@localhost", GIT_COMMITTER_NAME: "agent", GIT_COMMITTER_EMAIL: "agent@localhost" } })
    if (result.exitCode !== 0) throw new Error(`${script}: ${result.stderr}`)
    return result.stdout.trimEnd()
  }
  return {
    host, at, sh, built,
    file: (path: string): string => join(at("project"), path),
    text: (path: string): string => readFileSync(join(at("project"), path), "utf8"),
    /** Brings the machine from its image to a later capture. */
    start: async (capture: Capture, { tree = "project", runsSetup = false, commit = capture.commit } = {}) =>
      host.start(startFilesOf(capture, { workTree: at(tree), runsSetup, commit }), (await home.landings.startOf(capture.directory, commit, { commit: image.commit, head: image.checkout.head })).pack),
  }
}

/** The side of the project's computer, on a machine that it reaches without a connection. */
function workOn(host: HostWork, home: Project, state: WorkState, options: { readonly save?: (state: WorkState) => Promise<void>; readonly mergeAnswer?: () => void; readonly takeScratch?: MachineScratch["take"]; readonly record?: LandingRecordTarget } = {}) {
  const none = new Uint8Array(0)
  return createMachineWork({
    landings: home.landings, turns: createConflictTurns(), onTurnWait: () => {}, directory: home.root, agent: "a", state, ...(options.save ? { save: options.save } : {}), ...(options.record ? { record: () => options.record } : {}),
    machine: {
      scratch: { send: async () => {}, take: options.takeScratch ?? (async () => []) },
      work: {
        start: async () => { throw new Error("unused") },
        async capture(request) {
          const { answer, bytes } = await host.capture(request)
          return { value: answer, bytes: Uint8Array.from(bytes ?? none) }
        },
        async merge(request, pack) {
          const value = await host.merge(request, pack)
          options.mergeAnswer?.()
          return { value, bytes: none }
        },
        leftovers: async () => ({ value: { items: await host.leftovers() }, bytes: none }),
      },
    },
  })
}

const status = "git status --porcelain=v1 --branch"
/** Everything of the agent's repository that it can see. */
const VISIBLE = "git rev-parse HEAD; git for-each-ref; git stash list; git status --porcelain=v1; git ls-files --stage; git reflog"

/** A project with a staged, an uncommitted, and a new file, one that is ignored, and a setup script. */
async function changedProject(setup = SETUP): Promise<Project> {
  const home = await project({ setup: (files) => {
    files.write(".agents/setup", setup)
    files.write(".gitignore", "node_modules/\n*.log\n")
    files.write("package.json", "{}\n")
  } })
  home.write("staged.txt", "staged\n")
  await home.git("add", "staged.txt")
  home.write("staged.txt", "staged, then changed\n")
  home.write("new.txt", "new\n")
  home.write("x.log", "log\n")
  return home
}

async function started(home: Project) {
  const capture = await home.capture("a")
  const machine = await machineOf(home, capture)
  await machine.start(capture)
  return { machine, capture }
}

describe.skipIf(process.platform === "win32")("the files of a cloud machine", () => {
  test("are those of the project's directory, with its status, and without its remote, its state, and what the setup script made", async () => {
    const home = await changedProject()
    await home.git("remote", "add", "origin", "https://user:token@example.com/project.git")
    home.write(".flywheel/config.toml", "secret\n")
    const machine = await machineOf(home, await home.capture("a"))

    expect(machine.built).toEqual({})
    expect(await machine.sh(status)).toBe((await home.git("status", "--porcelain=v1", "--branch")).split("\n").filter((line) => !line.includes(".flywheel")).join("\n"))
    expect(await machine.sh("git diff --cached; git log --format=%H")).toBe(await home.git("diff", "--cached") + "\n" + await home.git("log", "--format=%H"))
    expect(await machine.sh("git remote -v")).toBe("")
    expect(await machine.sh("git rev-parse --is-shallow-repository")).toBe("false")
    expect([machine.text("lines.txt"), machine.text("node_modules/runs")]).toEqual([home.text("lines.txt"), "run\n"])
    expect(["x.log", ".flywheel"].map((path) => existsSync(machine.file(path)))).toEqual([false, false])
  })

  test("a repository with a shallow history builds and starts", async () => {
    const whole = await changedProject()
    await whole.git("commit", "-qam", "second")
    const clone = join(dirname(whole.root), "clone")
    await whole.git("clone", "-q", "--depth", "1", `file://${whole.root}`, clone)
    writeFileSync(join(clone, "new.txt"), "newer\n")
    const capture = await whole.landings.capture(clone, ["a"])
    const machine = await machineOf(whole, capture)
    expect(await machine.sh("git rev-parse --is-shallow-repository; git rev-list --count HEAD; git fsck 2>&1 | grep -c missing || true")).toBe("true\n1\n0")

    await whole.git("-C", clone, "fetch", "--unshallow")
    await machine.start(await whole.landings.capture(clone, ["a"]))
    // The older image still lacks the first commit.
    expect(await machine.sh("git rev-list --count HEAD")).toBe("1")
  })

  test("reach a later capture from an older image, and an unchanged file keeps its time", async () => {
    const home = await changedProject()
    const machine = await machineOf(home, await home.capture("image"))
    // A copy of the disk also changes what Git knows of a file, as the layers of an image do.
    utimesSync(machine.file("package.json"), 1_000, 1_000)
    await home.git("commit", "-qam", "later")
    home.write("lines.txt", withLine(3, "uncommitted"))
    home.remove("new.txt")
    await home.git("switch", "-qc", "topic")
    const capture = await home.capture("a")

    expect(await machine.start(capture)).toEqual({})
    expect(await machine.sh(status)).toBe(await home.git("status", "--porcelain=v1", "--branch"))
    expect(machine.text("lines.txt")).toBe(withLine(3, "uncommitted"))
    expect(statSync(machine.file("package.json")).mtimeMs).toBe(1_000_000)
    expect(machine.text("node_modules/runs")).toBe("run\n")
  })

  test("a setup script that fails is answered with the end of its output, and the files are in place", async () => {
    const home = await changedProject()
    const machine = await machineOf(home, await home.capture("image"))
    home.write(".agents/setup", "echo second version\nmissing-tool --now\n")
    const { setupFailure } = await machine.start(await home.capture("a"), { runsSetup: true })
    expect(setupFailure).toMatch(/second version[\s\S]*missing-tool[\s\S]*exit code 127/)
    expect(machine.text("new.txt")).toBe("new\n")
  })

  test("move to another work tree of the project, where the old path still leads to what the setup installed", async () => {
    const home = await changedProject()
    const machine = await machineOf(home, await home.capture("image"))
    const tree = join(dirname(home.root), "tree")
    await home.git("worktree", "add", "-q", tree, "-b", "topic")
    writeFileSync(join(tree, "only-there.txt"), "there\n")
    await machine.start(await home.landings.capture(tree, ["a"]), { tree: "other" })
    expect(await machine.sh(status, machine.at("other"))).toBe("## topic\n?? only-there.txt")
    expect(readFileSync(join(machine.at("project"), "node_modules", "runs"), "utf8")).toBe("run\n")
  })

  test("an untracked environment file stays on the project's computer, and a tracked one does not", async () => {
    const home = await project({ setup: (files) => { files.write(".env.example", "A=\n") } })
    home.write(".env", "A=secret\n")
    const capture = await home.capture("a")
    const machine = await machineOf(home, capture)
    expect(capture.withheld).toEqual([".env"])
    expect([existsSync(machine.file(".env")), machine.text(".env.example")]).toEqual([false, "A=\n"])
    // The landing sees the file here as newer than the capture, and must neither send nor delete it.
    writeFileSync(machine.file("work.txt"), "work\n")
    expect(await workOn(machine.host, home, firstWorkState(capture.commit)).land("handoff")).toEqual({ kind: "landed" })
    expect(home.text(".env")).toBe("A=secret\n")
  })
})

/** A tool host whose archive holds nothing, for an image that nobody builds. */
function emptyBundle(digest: string): ToolHostBundle {
  const path = join(directory("cloud-machine-bundle-"), "tool-host.tgz")
  writeFileSync(path, "archive")
  return { path, digest, sha256: "0".repeat(64), bytes: 7, runtime: Bun.version }
}

describe.skipIf(process.platform === "win32")("what is sent for the machines of a project", () => {
  test.each(["base", "overlay"])("an image gets one archive with the whole project, and nothing that is ignored, secret, or a remote (%s)", async (host) => {
    const home = await changedProject()
    await home.git("remote", "add", "origin", "https://user:token@example.com/project.git")
    home.write(".env", "A=secret\n")
    const capture = await home.capture("a")
    const out = directory("cloud-machine-archive-")
    const bundle = emptyBundle(host === "base" ? CLOUD_BASE.digest : "0123456789abcdef")
    {
      await using archive = await createImageArchive({ landings: home.landings, capture, bundle, userDataRoot: "/srv/person/.flywheel" })
      expect(archive.inputs).toEqual({ ...capture.setup, recipe: recipeOf(bundle), commit: capture.commit, head: await home.git("rev-parse", "HEAD") })
      await Bun.write(join(out, "image.zip"), archive.file)
    }
    const sh = async (script: string): Promise<string> => {
      const result = await run(["bash", "-euc", script], { cwd: out, timeoutMs: 60_000 })
      if (result.exitCode !== 0) throw new Error(result.stderr)
      return result.stdout.trimEnd()
    }
    expect((await sh("unzip -q image.zip && git init -q --bare all.git && cp project/pack-* all.git/objects/pack/ && find . -maxdepth 2 -type f -not -path './all.git/*' | sed 's/-[0-9a-f]*\\./-N./' | sort")).split("\n")).toEqual(["./Dockerfile", "./image.zip", "./project/pack-N.idx", "./project/pack-N.pack", "./project/start.json", ...(host === "base" ? [] : ["./tool-host.tgz"])])
    const docker = readFileSync(join(out, "Dockerfile"), "utf8")
    if (host === "overlay") {
      expect(readFileSync(join(out, "tool-host.tgz"))).toEqual(readFileSync(bundle.path))
      expect(docker).toContain(bundle.digest)
    }
    // The agent's user has to make the session folders of a project whose data is in the Flywheel folder.
    const command: string[] = JSON.parse(/^RUN (.*chown.*)$/m.exec(docker)?.[1] ?? "[]")
    expect(command[2]).toContain('chown agent:agent "$folder"')
    expect(command.slice(4)).toEqual(expect.arrayContaining(["/", home.root, "/srv", "/srv/person", "/srv/person/.flywheel"]))
    const files = (await sh(`git --git-dir=all.git ls-tree -r --name-only ${capture.commit}`)).split("\n")
    expect([files.includes("new.txt"), files.includes(".env"), files.includes("x.log")]).toEqual([true, false, false])
    expect(await sh("grep -c 'user:token\\|A=secret' Dockerfile project/start.json || true")).toBe("Dockerfile:0\nproject/start.json:0")
  })

  test("a start holds the difference to the image, through an address when it is large, and says whether the setup runs again", async () => {
    const home = await changedProject()
    const { commit, setup, checkout: { head } } = await home.capture("image")
    const image = { ...setup, recipe: "1", commit, head }
    const shared: number[] = []
    const share = async (file: Blob) => {
      shared.push(file.size)
      return { address: "https://store.test/file", sha256: "0".repeat(64), [Symbol.asyncDispose]: async () => { shared.push(0) } }
    }
    const prepare = async () => prepareMachineStart({ landings: home.landings, capture: await home.capture("a"), image, share })
    {
      await using start = await prepare()
      expect([start.objects.kind, start.files.runsSetup]).toEqual(["bytes", false])
    }
    home.write("large", crypto.getRandomValues(new Uint8Array(60_000)))
    for (let part = 0; part < 25; part += 1) home.write(`large-${part}`, crypto.getRandomValues(new Uint8Array(60_000)))
    {
      await using start = await prepare()
      expect([start.objects.kind, start.files.runsSetup]).toEqual(["address", false])
      expect(shared).toHaveLength(1)
      expect(shared[0]).toBeGreaterThan(0)
    }
    home.write("package.json", '{"name":"other"}\n')
    await home.git("commit", "-qam", "later")
    {
      await using start = await prepare()
      expect([start.objects.kind, start.files.runsSetup]).toEqual(["address", true])
    }
    // The upload is deleted after its use.
    expect(shared.at(-1)).toBe(0)
  })
})

describe.skipIf(process.platform === "win32")("a capture", () => {
  test("changes nothing that the agent sees, leaves out ignored files, and answers unchanged files without a pack", async () => {
    const { machine, capture } = await started(await changedProject())
    const { host } = machine
    await machine.sh("echo c > committed.txt; git add committed.txt; git commit -qm work; echo s > s.txt; git add s.txt; echo u > u.txt; echo l > y.log")
    const before = await machine.sh(VISIBLE)
    const request = { base: capture.commit, since: capture.commit, conflicts: [] }
    const first = await host.capture(request)
    expect(await machine.sh(VISIBLE)).toBe(before)
    if (first.answer.kind !== "captured") throw new Error(first.answer.kind)
    expect((await machine.sh(`git ls-tree -r --name-only ${first.answer.commit}`)).split("\n")).toEqual([".agents/setup", ".gitignore", "committed.txt", "lines.txt", "new.txt", "package.json", "s.txt", "staged.txt", "u.txt"])
    expect(await host.capture({ ...request, since: first.answer.commit })).toEqual({ answer: { kind: "unchanged", unresolved: [], unread: [] } })

    // An earlier capture is not a reason to keep an agent's file when the rules change. A file in the base stays.
    writeFileSync(machine.file(".gitignore"), "*.txt\nnode_modules/\n*.log\n")
    writeFileSync(machine.file("lines.txt"), "changed\n")
    const later = await host.capture({ ...request, since: first.answer.commit })
    if (later.answer.kind !== "captured") throw new Error(later.answer.kind)
    const files = (await machine.sh(`git ls-tree -r --name-only ${later.answer.commit}`)).split("\n")
    expect(files.filter(name => name.endsWith(".txt"))).toEqual(["lines.txt", "new.txt", "staged.txt"])
    expect(await machine.sh(`git show ${later.answer.commit}:lines.txt`)).toBe("changed")
  })

  test("logs the failure kind without the machine's text", async () => {
    const home = await project()
    const { machine, capture } = await started(home)
    const failed = Promise.withResolvers<void>()
    using warn = spyOn(Log.create({ service: "cloud-machine-work" }), "warn").mockImplementation(() => { failed.resolve() })
    const work = workOn({ ...machine.host, capture: async () => { throw new Error("private file content") } }, home, firstWorkState(capture.commit))
    work.wrote()
    await failed.promise
    await work.stop()
    expect(warn.mock.calls[0]?.[1]).toMatchObject({ sessionId: "a", reason: "Error" })
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private file content")
  })

  test("a scratch failure leaves both the repository warning and the landing intact", async () => {
    const home = await project()
    const { machine, capture } = await started(home)
    await machine.sh("echo lost > lines.txt; git stash push -qm hidden")
    writeFileSync(machine.file("work.txt"), "work\n")
    using warn = spyOn(Log.create({ service: "cloud-machine-work" }), "warn")
    const work = workOn(machine.host, home, firstWorkState(capture.commit), {
      takeScratch: async () => { throw new Error("private scratch path") },
    })
    const notice = await work.leftBehind()
    expect(notice).toContain("stash@{0}")
    expect(notice).toContain("scratch files")
    expect(await work.leftBehind()).toBeUndefined()
    expect(await work.land("end")).toEqual({ kind: "landed" })
    expect(home.text("work.txt")).toBe("work\n")
    expect(warn).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private scratch path")
    await work.stop()

    const loss = new MachineLost("ended", "machine ended")
    const lost = workOn(machine.host, home, firstWorkState(capture.commit), { takeScratch: async () => { throw loss } })
    expect(await lost.land("end").catch((error: unknown) => error)).toBe(loss)
    expect(await lost.leftBehind().catch((error: unknown) => error)).toBe(loss)
  })

  test("over the pack limit keeps the newest smaller edits without landing a partial capture", async () => {
    const home = await project({ setup: files => { files.write("existing.bin", "original\n") } })
    const capture = await home.capture("a")
    // Exercise Git's actual output truncation without a 100 MB fixture.
    const machine = await machineOf(home, capture, (command, options) =>
      run(command, command.includes("pack-objects") ? { ...options, maxOutputBytes: 2_000 } : options))
    const work = workOn(machine.host, home, firstWorkState(capture.commit))
    writeFileSync(machine.file("new.bin"), crypto.getRandomValues(new Uint8Array(6_000)))
    writeFileSync(machine.file("existing.bin"), crypto.getRandomValues(new Uint8Array(4_000)))
    writeFileSync(machine.file("lines.txt"), "early edit\n")
    expect(await work.land("handoff")).toMatchObject({ kind: "refused", text: expect.stringContaining("new.bin, existing.bin") })

    expect(work.newest?.omitted).toEqual(["new.bin", "existing.bin"])
    expect(await work.land("handoff")).toMatchObject({ kind: "refused", text: expect.stringContaining("new.bin, existing.bin") })
    writeFileSync(machine.file("lines.txt"), "late edit\n")
    const result = await work.land("end")
    if (result.kind !== "unlanded") throw new Error(result.kind)
    expect(result.work.files).toEqual(["new.bin", "existing.bin"])
    expect(result.work.reason).toContain("lost with it")
    const [, commit, gitDir] = /^commit (\w+) in (.*)$/.exec(result.work.kept ?? "") ?? []
    expect(commit).toBeDefined()
    const kept = (...args: string[]) => home.git(`--git-dir=${gitDir}`, ...args)
    expect(await kept("show", `${commit}:lines.txt`)).toBe("late edit")
    expect(await kept("show", `${commit}:existing.bin`)).toBe("original")
    expect(await kept("ls-tree", "--name-only", `${commit}`, "new.bin")).toBe("")
    expect(home.text("lines.txt")).not.toBe("late edit\n")

    writeFileSync(machine.file("existing.bin"), "small\n")
    writeFileSync(machine.file(".gitignore"), "new.bin\n")
    expect(await work.land("handoff")).toEqual({ kind: "landed" })
    expect([home.text("lines.txt"), home.text("existing.bin"), home.exists("new.bin")]).toEqual(["late edit\n", "small\n", false])
  })

  test("over the limit with many changes needs only one smaller pack, also after another edit", async () => {
    const machine = await project({ setup: files => files.write("base.bin", crypto.getRandomValues(new Uint8Array(9_000))) })
    const base = await machine.git("rev-parse", "HEAD")
    let packs = 0
    const repository = new WorkRepository(machine.at(".git"), machine.root, (command, options) => {
      if (command.includes("pack-objects")) packs++
      return run(command, options)
    }, [])
    const files = Array.from({ length: 64 }, (_, i) => `out-${i}.bin`)
    for (const [i, file] of files.entries()) machine.write(file, crypto.getRandomValues(new Uint8Array(10_000 + i)))
    machine.write("copy.bin", readFileSync(machine.at("out-0.bin")))
    machine.write("base-copy.bin", readFileSync(machine.at("base.bin")))
    machine.write("text.txt", "line\n".repeat(1_999))
    machine.write("largest.txt", "x".repeat(50_000))
    // Room for 32 distinct binaries, the compressed text and Git's metadata.
    const limit = 325_000
    for (const edit of ["first", "second"]) {
      machine.write("lines.txt", edit)
      const { tree } = await repository.take(base)
      packs = 0
      expect(await repository.packWithin(limit, await repository.commit(tree), [base])).toBeUndefined()
      const capture = await repository.smallerPack(base, tree, limit)
      expect(capture.bytes.byteLength).toBeLessThanOrEqual(limit)
      expect(capture.omitted).toEqual(["largest.txt", ...files.slice(32).toReversed()])
      expect(packs).toBe(2)
    }
  })

  test("and the answer to a conflict hold only the objects that changed, in a repository of any size", async () => {
    const home = await changedProject()
    const { machine, capture } = await started(home)
    writeFileSync(machine.file("lines.txt"), withLine(5, "agent"))
    home.write("lines.txt", withLine(5, "person"))
    const captured = await machine.host.capture({ base: capture.commit, since: capture.commit, conflicts: [] })
    if (captured.answer.kind !== "captured" || !captured.bytes) throw new Error(captured.answer.kind)
    const landing = await home.landings.land({ directory: home.root, agent: "a", base: capture.commit, work: captured.answer.commit, pack: captured.bytes })
    if (landing.kind !== "conflict") throw new Error(landing.kind)
    // The commit, its top folder, and the one file.
    expect([captured.bytes, landing.pack].map((pack) => Buffer.from(pack).readUInt32BE(8))).toEqual([3, 3])
  })

  test("still works after the agent deleted and pruned its repository", async () => {
    const home = await changedProject()
    const { machine, capture } = await started(home)
    writeFileSync(machine.file("work.txt"), "work\n")
    await machine.sh("rm -rf .git")
    expect(await workOn(machine.host, home, firstWorkState(capture.commit)).land("handoff")).toEqual({ kind: "landed" })
    expect(home.text("work.txt")).toBe("work\n")
  })

  test("from a lost machine starts another one, whose work lands beside what the project changed since", async () => {
    const home = await changedProject()
    const { machine, capture } = await started(home)
    writeFileSync(machine.file("lines.txt"), withLine(2, "first machine"))
    writeFileSync(machine.file("package.json"), '{"name":"changed"}\n')
    const lost = await machine.host.capture({ base: capture.commit, since: capture.commit, conflicts: [] })
    if (lost.answer.kind !== "captured" || !lost.bytes) throw new Error(lost.answer.kind)
    home.write("lines.txt", withLine(11, "person"))

    const commit = await home.landings.restore({ directory: home.root, agent: "a", base: capture.commit, work: lost.answer.commit, pack: lost.bytes }, capture.commit)
    const next = await machineOf(home, capture)
    await using start = await prepareMachineStart({
      landings: home.landings, capture, commit, image: { ...capture.setup, head: capture.checkout.head, commit: capture.commit, recipe: "1" },
      share: async () => { throw new Error("unexpected upload") },
    })
    if (start.objects.kind !== "bytes") throw new Error("missing pack")
    await next.host.start({ ...start.files, workTree: next.at("project") }, start.objects.pack)
    expect(next.text("node_modules/runs")).toBe("run\nrun\n")
    expect(next.text("lines.txt")).toBe(withLine(2, "first machine"))
    writeFileSync(next.file("more.txt"), "second machine\n")
    expect(await workOn(next.host, home, firstWorkState(capture.commit)).land("handoff")).toEqual({ kind: "landed" })
    expect([home.text("lines.txt"), home.text("more.txt")]).toEqual([withLine(11, "person", withLine(2, "first machine")), "second machine\n"])
  })
})

/** The record of a session whose store refuses the first `refusals` landings. */
function refusingRecord(refusals: number) {
  const tries: unknown[] = []
  const record: LandingRecordTarget = {
    conversationId: "conversation", sessionIds: ["a"],
    writer: {
      stageSessionContentNodes: async () => {},
      async record(fact) {
        tries.push(fact)
        if (tries.length <= refusals) throw new Error("the store is busy")
        return { ...fact, id: "1", position: 1, seq: 1, timestamp: 0, aggregateId: "session:a", sessionId: "a" }
      },
    },
  }
  return { record, tries }
}

describe.skipIf(process.platform === "win32")("a landing whose record the store refuses", () => {
  test("is repeated with the same work until the record is written, and only then gives a new base", async () => {
    const home = await project()
    const { machine, capture } = await started(home)
    const { record, tries } = refusingRecord(1)
    const saved: string[] = []
    const work = workOn(machine.host, home, firstWorkState(capture.commit), { record, save: async ({ base }) => { saved.push(base) } })
    writeFileSync(machine.file("work.txt"), "work\n")
    expect(await work.land("handoff")).toEqual({ kind: "landed" })
    expect([tries.length, saved.length, saved.includes(capture.commit)]).toEqual([2, 1, false])
    expect(home.text("work.txt")).toBe("work\n")
  })

  test("also retries an empty landing and resets the conflict after a restart", async () => {
    const home = await project()
    const { machine, capture } = await started(home)
    let stored = firstWorkState(capture.commit)
    const save = async (state: WorkState) => { stored = state }
    const first = workOn(machine.host, home, stored, { save })
    writeFileSync(machine.file("lines.txt"), withLine(5, "agent"))
    home.write("lines.txt", withLine(5, "person"))
    expect((await first.land("handoff")).kind).toBe("refused")
    await first.stop()

    const { record, tries } = refusingRecord(1)
    const next = workOn(machine.host, home, stored, { save, record })
    const base = stored.base
    writeFileSync(machine.file("lines.txt"), home.text("lines.txt"))
    expect(await next.land("handoff")).toEqual({ kind: "landed" })
    expect(tries).toHaveLength(2)
    expect(tries.at(-1)).toMatchObject({ payload: { base, mutationEvidence: { applied: 0 } } })
    expect(stored).toEqual({ base, conflicts: [], conflicted: 0, blocked: 0 })
  })

  test("again and again does not count as landed, and a later landing still records the whole work", async () => {
    const home = await project()
    const { machine, capture } = await started(home)
    const { record, tries } = refusingRecord(3)
    const work = workOn(machine.host, home, firstWorkState(capture.commit), { record })
    writeFileSync(machine.file("work.txt"), "work\n")
    expect(await work.land("handoff")).toMatchObject({ kind: "unlanded", work: { reason: expect.stringContaining("the store is busy"), files: ["work.txt"] } })
    expect(tries.length).toBe(3)
    expect(await work.land("end")).toEqual({ kind: "landed" })
    expect(tries.at(-1)).toMatchObject({ payload: { base: capture.commit, mutationEvidence: { applied: 1 } } })
  })
})

/** A project and a machine that changed the same files in ways that do not merge. */
async function conflicting() {
  const home = await project({ setup: (files) => {
    files.write("binary", new Uint8Array([0, 1, 2]))
    files.write("gone-here", "text\n")
    files.write("gone-there", "text\n")
  } })
  const { machine, capture } = await started(home)
  writeFileSync(machine.file("lines.txt"), withLine(5, "agent"))
  writeFileSync(machine.file("binary"), new Uint8Array([0, 1, 3]))
  writeFileSync(machine.file("gone-here"), "agent\n")
  rmSync(machine.file("gone-there"))
  writeFileSync(machine.file("clean.txt"), "agent\n")
  home.write("lines.txt", withLine(5, "person"))
  home.write("binary", new Uint8Array([0, 1, 4]))
  home.remove("gone-here")
  home.write("gone-there", "person\n")
  return { home, machine, capture }
}
const NOTES = ["binary", "gone-here", "gone-there"].map((name) => `${name}.flywheel-conflict`)

describe.skipIf(process.platform === "win32")("a conflict", () => {
  test("of each kind is visible in the machine's files, blocks the next landing until it is resolved, and then lands", async () => {
    const { home, machine, capture } = await conflicting()
    const before = home.snapshot()
    const work = workOn(machine.host, home, firstWorkState(capture.commit))
    const refused = await work.land("handoff")

    expect(refused).toMatchObject({ kind: "refused", text: expect.stringContaining("binary, gone-here, gone-there, lines.txt") })
    expect(home.snapshot()).toEqual(before)
    expect(machine.text("lines.txt")).toContain("<<<<<<< project\nperson\n=======\nagent\n>>>>>>> yours\n")
    expect(NOTES.map((note) => machine.text(note).split("\n")[1])).toEqual([
      expect.stringContaining("it is not text"), expect.stringContaining("The project deleted this file"), expect.stringContaining("You deleted this file"),
    ])
    const [, own] = /Your version: (git cat-file -p \w+)/.exec(machine.text(NOTES[0]!)) ?? []
    expect(await machine.sh(`${own} | od -An -tu1 | tr -s ' '`)).toBe(" 0 1 3")

    writeFileSync(machine.file("lines.txt"), withLine(5, "both"))
    expect(await work.land("handoff")).toMatchObject({ kind: "refused", text: expect.stringContaining(": binary, gone-here, gone-there") })
    for (const note of NOTES) rmSync(machine.file(note))
    expect(await work.land("handoff")).toEqual({ kind: "landed" })
    expect([home.text("lines.txt"), home.text("clean.txt"), home.text("gone-here"), NOTES.some((note) => home.exists(note))]).toEqual([withLine(5, "both"), "agent\n", "agent\n", false])
  })

  test("at an end that nobody can act on fails, keeps the work, and leaves the machine's files as they are", async () => {
    const { home, machine, capture } = await conflicting()
    const landing = await workOn(machine.host, home, firstWorkState(capture.commit)).land("end")
    expect(landing).toMatchObject({ kind: "unlanded", work: { files: ["binary", "gone-here", "gone-there", "lines.txt"], kept: expect.stringContaining("commit ") } })
    expect(machine.text("lines.txt")).toBe(withLine(5, "agent"))
  })

  test.each(["pause", "end"] as const)("that still has markers at %s does not stop the scratch transfer", async (purpose) => {
    const { home, machine, capture } = await conflicting()
    const takeScratch = mock(async () => [])
    const work = workOn(machine.host, home, firstWorkState(capture.commit), { takeScratch })
    expect((await work.land("handoff")).kind).toBe("refused")
    takeScratch.mockClear()
    expect((await work.land(purpose)).kind).toBe("unlanded")
    expect(takeScratch).toHaveBeenCalledTimes(1)
  })

  test("that stays unresolved ends the attempt at the third refusal, and the work is kept", async () => {
    const { home, machine, capture } = await conflicting()
    const work = workOn(machine.host, home, firstWorkState(capture.commit))
    const kinds: string[] = []
    for (let turn = 0; turn < 4; turn += 1) kinds.push((await work.land("handoff")).kind)
    expect(kinds).toEqual(["refused", "refused", "refused", "unlanded"])
    expect(home.text("lines.txt")).toBe(withLine(5, "person"))
  })

  test("the third new conflict ends the attempt", async () => {
    const home = await project()
    const { machine, capture } = await started(home)
    const work = workOn(machine.host, home, firstWorkState(capture.commit))
    const kinds: string[] = []
    for (let turn = 0; turn < 3; turn += 1) {
      writeFileSync(machine.file("lines.txt"), withLine(5, `agent ${turn}`))
      home.write("lines.txt", withLine(5, `person ${turn}`))
      kinds.push((await work.land("handoff")).kind)
    }
    expect(kinds).toEqual(["refused", "refused", "unlanded"])
  })

  test("whose merge was cut off by a restart is known to the next runtime, so no newer change is undone", async () => {
    const { home, machine, capture } = await conflicting()
    let stored = firstWorkState(capture.commit)
    const cut = workOn(machine.host, home, stored, { save: async (state) => { stored = state }, mergeAnswer: () => { throw new Error("Flywheel stopped") } })
    await cut.land("handoff")
    expect(stored.merging).toBeDefined()

    const mergedBase = stored.merging?.base
    const second = Promise.withResolvers<void>()
    let captures = 0
    const next = workOn({
      ...machine.host,
      async capture(request) {
        const answer = await machine.host.capture(request)
        if (++captures === 2) setImmediate(second.resolve)
        return answer
      },
    }, home, stored, { save: async state => { stored = state } })
    // Two calls also draw a second answer when the first one did not recover the merge.
    next.wrote()
    next.wrote()
    await second.promise
    expect(next.newest?.base).toBe(mergedBase)
    expect(stored).toMatchObject({ base: mergedBase, conflicted: 1, blocked: 0 })
    expect(stored.merging).toBeUndefined()
    expect(await next.land("handoff")).toMatchObject({ kind: "refused", text: expect.stringContaining("lines.txt") })
    writeFileSync(machine.file("lines.txt"), withLine(5, "both"))
    for (const note of NOTES) rmSync(machine.file(note))
    expect(await next.land("handoff")).toEqual({ kind: "landed" })
    expect([home.text("lines.txt"), home.text("gone-there")]).toEqual([withLine(5, "both"), "person\n"])
  })
})

test.skipIf(process.platform === "win32")("only repository work whose content no landing brings is named", async () => {
  const { machine } = await started(await project({ setup: files => { files.write("steps.txt", "start\n") } }))
  await machine.sh(`
    echo landed > landed.txt; git add .; git commit -qm 'on the current branch'
    git branch same-content
    git switch -qc side; echo side > side.txt; git add .; git commit -qm 'on a side branch'; git switch -q main
    git worktree add -q ../linked -b linked; echo loose > ../linked/loose.txt
    git worktree add -q ../clean -b clean
    git checkout -q --detach; echo lost > lost.txt; git add .; git commit -qm 'on no branch'; git switch -q main
    git switch -qc modes; chmod +x lines.txt; git commit -qam 'only executable'; git switch -q main
    chmod +x lines.txt; git stash push -qm mode
    echo staged > lines.txt; git add lines.txt; git restore --source=HEAD --worktree lines.txt; git stash push -qm staged
    echo step > steps.txt; git add steps.txt; echo final > steps.txt; git stash push -qm reapplied; git stash apply -q
    mkdir nested; git -C nested init -q
  `)
  const items = await machine.host.leftovers()
  expect(items.map(({ kind, detail }) => `${kind}: ${detail}`).sort()).toEqual([
    "branch: 1 commit, the last one: on a side branch",
    "branch: 1 commit, the last one: only executable",
    "commit: on no branch: on no branch",
    "repository: a Git repository inside your directory",
    "stash: On main: mode",
    "stash: On main: staged",
    "worktree: 1 uncommitted change",
  ])
})

test("scratch files cross once, within the limit, and without what the runtime or a repository put there", async () => {
  const sessions = directory("cloud-machine-scratch-")
  const write = (path: string, content: string): void => {
    mkdirSync(dirname(join(sessions, path)), { recursive: true })
    writeFileSync(join(sessions, path), content)
  }
  write("s1/scratch/notes/a.md", "note")
  write("s1/scratch/large.bin", "x".repeat(100))
  write("s1/scratch/clone/.git/HEAD", "ref")
  write("s1/scratch/clone/file", "file")
  write("s1/scratch/other/.GIT/HEAD", "ref")
  write("s1/scratch/other/file", "file")
  write("s1/scratch/search-shims/rg", "shim")
  write("s1/scratch/Bin/tool", "reserved")
  write("s1/scratch/FLYWHEEL-agent-bg-id.log", "log")
  write("s1/owner.pid", "1")
  const ask = (sinceMs: number, pending: readonly string[], maxBytes = 50) => changedScratch({ sessions, sinceMs, pending, maxBytes }, () => false)

  const { answer, bytes } = await ask(0, [])
  expect(answer.files).toEqual([{ path: join(sessions, "s1/scratch/notes/a.md"), size: 4, executable: false }])
  expect(new TextDecoder().decode(bytes)).toBe("note")
  expect(answer.left.map(({ path, reason }) => [path, reason]).sort()).toEqual([[join(sessions, "s1/scratch/clone"), "repository"], [join(sessions, "s1/scratch/large.bin"), "size"], [join(sessions, "s1/scratch/other"), "repository"]])
  const later = await ask(Date.now() + 1_000, [join(sessions, "s1/scratch/large.bin")], 200)
  expect(later.answer.files.map(({ path }) => path)).toEqual([join(sessions, "s1/scratch/large.bin")])
})