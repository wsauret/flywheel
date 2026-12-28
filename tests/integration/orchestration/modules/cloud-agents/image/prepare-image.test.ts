import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createCliLauncher } from "../../../../../../src/cli/account-service/runtime-launch.js"
import { ownedCommandRunner, type OwnedCommandRunner } from "../../../../../../src/infra/owned-command.js"
import { privateTemporaryRoot } from "../../../../../../src/infra/platform/files/private-temporary-root.js"
import type { PreparedImage } from "../../../../../../src/orchestration/modules/cloud-agents/control/ports.js"
import { CLOUD_BASE } from "../../../../../../src/orchestration/modules/cloud-agents/image/image-archive.js"
import { createPrepareImage } from "../../../../../../src/orchestration/modules/cloud-agents/image/prepare-image.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"
import { landingHarness, LINES, withLine } from "../landing/_landing-harness.js"

/** What a build sends for a real project, read beside the executor that lands into the same project. */

setDefaultTimeout(60_000)
const project = landingHarness()
const directory = temporaryDirectories()
let launcher: Awaited<ReturnType<typeof createCliLauncher>>
let run: OwnedCommandRunner
beforeAll(async () => {
  launcher = await createCliLauncher()
  run = ownedCommandRunner(launcher.scope)
})
afterAll(async () => { await launcher.dispose() })

const never = new AbortController().signal
/** The folders of the readings and archives of this process. */
const readings = (): string[] => readdirSync(privateTemporaryRoot(tmpdir(), "fw-machine-image")).filter((name) => name.startsWith(`${process.pid}-`))

function prepare(root: string, allowed: readonly string[] = [], signal = never) {
  return createPrepareImage({
    run, userDataRoot: "/home/person/.flywheel", bundle: async () => {
      const path = join(directory("cloud-image-bundle-"), "tool-host.tgz")
      writeFileSync(path, "archive")
      return { path, digest: CLOUD_BASE.digest, sha256: "0".repeat(64), bytes: 7, runtime: Bun.version }
    },
  })(root, allowed, signal)
}
async function prepared(...options: Parameters<typeof prepare>): Promise<PreparedImage> {
  const answer = await prepare(...options)
  if (answer.kind === "refused") throw new Error(answer.reason)
  return answer
}

test.skipIf(process.platform === "win32")("unrelated projects share one immutable base and keep their setup and history separate", async () => {
  const bases = new Set<string>()
  for (const [name, other] of [["alpha", "beta"], ["beta", "alpha"]] as const) {
    const setup = `echo ${name} > installed.txt\n`
    const home = await project()
    home.write(".agents/setup", setup)
    home.write(name, name)
    await using files = await prepared(home.root)
    await using archive = await files.archive()
    const cwd = directory("cloud-project-")
    await Bun.write(join(cwd, "image.zip"), archive.file)
    const unpack = await run(["bash", "-euc", "unzip -q image.zip && git init -q && cp project/pack-* .git/objects/pack/"], { cwd, timeoutMs: 60_000 })
    if (unpack.exitCode !== 0) throw new Error(unpack.stderr)
    const docker = await Bun.file(join(cwd, "Dockerfile")).text()
    const base = docker.slice(0, docker.indexOf("\n"))
    expect(base).toMatch(/^FROM .+@sha256:[0-9a-f]{64}$/)
    bases.add(base)
    const script = await run(["git", "show", `${archive.inputs.commit}:.agents/setup`], { cwd, timeoutMs: 60_000 })
    expect(script.stdout).toBe(setup)
    const tree = await run(["git", "ls-tree", "--name-only", archive.inputs.commit, "--", name, other], { cwd, timeoutMs: 60_000 })
    expect(tree.stdout).toBe(`${name}\n`)
  }
  expect(bases.size).toBe(1)
})

test("the facts name every untracked environment file, and count what goes to AWS and nothing else", async () => {
  const home = await project({ setup: (files) => {
    files.write(".gitignore", "*.log\nsecret/\n")
    files.write(".env.test", "TRACKED=1\n")
  } })
  home.write("new.txt", "12345")
  home.write("x.log", "ignored")
  home.write("secret/.env", "IGNORED=1")
  home.write("app/.env.local", "B=22")
  home.write(".env", "A=1")
  const sent = [LINES, "*.log\nsecret/\n", "TRACKED=1\n", "12345"]
  const bytes = sent.reduce((sum, content) => sum + content.length, 0)
  {
    await using files = await prepared(home.root)
    expect(files).toMatchObject({ files: 4, bytes, setupScript: false, environmentFiles: [".env", "app/.env.local"] })
  }
  home.write(".agents/setup", "true\n")
  await using allowing = await prepared(home.root, [".env"])
  expect(allowing).toMatchObject({ files: 6, bytes: bytes + "true\n".length + "A=1".length, setupScript: true, environmentFiles: [".env", "app/.env.local"] })
  await using archive = await allowing.archive()
  const root = privateTemporaryRoot(tmpdir(), "fw-machine-image")
  expect(readings().map((name) => readdirSync(join(root, name)))).toContainEqual(["image.zip"])
  expect(await allowing.inputs()).toEqual(archive.inputs)
  expect(archive.inputs).toMatchObject({ head: await home.git("rev-parse", "HEAD") })
})

test("a reading and a landing of the executor work on one project at the same time, and the reading leaves nothing", async () => {
  const home = await project()
  const machine = await home.machine("a")
  machine.write("lines.txt", withLine(3, "from the machine"))
  const before = await home.gitState()
  const [landing, ...reads] = await Promise.all([machine.land(), prepared(home.root), prepared(home.root)])
  expect(landing.kind).toBe("landed")
  expect(home.text("lines.txt")).toBe(withLine(3, "from the machine"))
  for (const read of reads) {
    await using files = read
    await using archive = await files.archive()
    expect(archive.file.size).toBeGreaterThan(0)
  }
  expect(await home.gitState()).toEqual(before)
  machine.write("lines.txt", withLine(4, "and again", withLine(3, "from the machine")))
  expect((await machine.land()).kind).toBe("landed")
  expect(readings()).toEqual([])
})

test("a folder that cannot have an image is refused with a sentence that says what to do", async () => {
  const [plain, repository, other] = [await project({ git: false }), await project(), await project()]
  const refusal = async (root: string): Promise<string> => {
    const answer = await prepare(root)
    return answer.kind === "refused" ? answer.reason : "prepared"
  }
  expect(await refusal(plain.root)).toContain("not a Git repository")
  await plain.git("init", "-q")
  expect(await refusal(plain.root)).toContain("no Git commit yet")
  repository.write("inner/file.txt", "a")
  expect(await refusal(repository.at("inner"))).toBe(`This project is a folder inside the Git repository ${repository.root}. Open that folder as the project to use cloud agents.`)
  expect(await refusal(repository.at(".git"))).toContain("without a work tree")
  await repository.git("-c", "protocol.file.allow=always", "submodule", "add", "-q", other.root, "vendor/other")
  expect(await refusal(repository.root)).toContain("Git submodules (vendor/other)")
  // A clone has the submodule only in its index.
  await repository.git("commit", "-qm", "add submodule")
  const clone = join(dirname(repository.root), "clone")
  await repository.git("clone", "-q", repository.root, clone)
  expect(await refusal(clone)).toContain("Git submodules (vendor/other)")
  expect(readings()).toEqual([])
})

test("a stop ends a reading and leaves nothing, and the next reading removes what a crash left", async () => {
  const home = await project()
  const stop = new AbortController()
  const reading = prepare(home.root, [], stop.signal).then(() => "read", () => "ended")
  stop.abort()
  expect(await reading).toBe("ended")
  expect(readings()).toEqual([])
  // No process has this id, which is above the highest one of each system.
  const abandoned = join(privateTemporaryRoot(tmpdir(), "fw-machine-image"), "4194305-crash")
  mkdirSync(abandoned)
  await using files = await prepared(home.root)
  expect(files.files).toBe(1)
  expect(existsSync(abandoned)).toBe(false)
})
