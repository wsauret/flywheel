import { afterEach, describe, expect, test } from "bun:test"
import { appendFileSync, existsSync, linkSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { AuthProfileStore } from "../../../../../../src/infra/providers/auth/store/auth-profile-store.js"
import type { AccessSource } from "../../../../../../src/protocol/modules/cloud-agents/access.js"
import { createProjectAccess } from "../../../../../../src/orchestration/modules/cloud-agents/agents/project-access.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"
import { ownedCommandResult } from "../../../../../helpers/owned-command-fake.js"
import { eventually, oneMachine, onSharedDisk } from "../_in-memory-machine.js"

const directory = temporaryDirectories()
const closing: (() => void)[] = []
afterEach(() => { for (const close of closing.splice(0)) close() })
const place = { account: "123456789012", region: "us-east-2" }
const signal = new AbortController().signal

function sources(identified: readonly AccessSource[], destination = () => place) {
  const home = realpathSync(directory("credential-source-"))
  const projectRoot = realpathSync(directory("credential-project-"))
  let assessment = { digest: "one", gaps: ["Browser login required"], proposals: identified.map(source => ({ source, purpose: "testing" })) }
  const calls: string[][] = []
  const deliver = createProjectAccess({
    projectRoot, home, userDataRoot: home, destination, environment: { TEST_TOKEN: "dummy-token", EXTRA_KEY: "not-shared" },
    read: (root, target) => root === projectRoot && target === place ? assessment : undefined,
    cli: { run: async args => {
      calls.push([...args])
      const name = args.at(-1)?.split("=")[1]
      if (name === "dropped") assessment = { ...assessment, proposals: [] }
      return ownedCommandResult(JSON.stringify({
        AccessKeyId: "DUMMY", SecretAccessKey: "dummy-key",
        SessionToken: name === "inject" ? "bad\n[other]" : "dummy-session",
        Expiration: name === "static" ? undefined : name === "expired" ? "2000-01-01T00:00:00Z" : "2099-01-01T00:00:00Z",
      }))
    } },
  })
  return { home, projectRoot, calls, deliver }
}

async function startMachine() {
  const userHome = realpathSync(directory("machine-home-"))
  const worker = oneMachine(realpathSync(directory("machine-work-")))
  closing.push(worker.close)
  const unused = async (): Promise<never> => { throw new Error("unused") }
  worker.useHost({ userHome, work: { ready: async () => {}, start: async () => ({}), capture: unused, merge: unused, leftovers: unused } })
  const runtime = worker.home()
  await runtime.machine.opened
  expect(runtime.machine.installAccess).toBeUndefined()
  await runtime.machine.work.start({
    files: { commit: "a".repeat(40), workTree: worker.root, format: "sha1", shallow: "", lineEndings: {}, ignoreRules: { excludes: "", pathspecs: [] }, runsSetup: true },
    objects: { kind: "bytes", pack: new Uint8Array() },
  })
  return { userHome, worker, ...runtime }
}

describe("project credentials on a new machine", () => {
  test("rechecks configured model variables on every launch before reading a service key", async () => {
    const { home, deliver } = sources([{ kind: "env", name: "TEST_TOKEN" }])
    let installs = 0
    const install = async () => { installs++; return true }
    await deliver(place, install, signal)
    expect(installs).toBe(1)
    const profile = await new AuthProfileStore(home).create("work")
    try {
      profile.writeFile("auth.json", JSON.stringify({ service: [{ id: "first", identity: "local", credential: { type: "api_key", key: "$TEST_TOKEN" } }] }))
    } finally { profile.close() }
    expect(await deliver(place, install, signal)).toContain("TEST_TOKEN")
    expect(installs).toBe(1)
  })

  test("withholds project credentials when another folder takes the served path before delivery", async () => {
    const { home, projectRoot, deliver } = sources([{ kind: "env", name: "SERVICE_KEY", file: "app/.env" }])
    mkdirSync(join(projectRoot, "app"))
    writeFileSync(join(projectRoot, "app/.env"), "SERVICE_KEY=original")
    let installs = 0
    const install = async () => { installs++; return true }
    await deliver(place, install, signal)
    expect(installs).toBe(1)
    renameSync(projectRoot, join(home, "moved"))
    mkdirSync(join(projectRoot, "app"), { recursive: true })
    writeFileSync(join(projectRoot, "app/.env"), "SERVICE_KEY=replacement")
    const news = await deliver(place, install, signal)
    expect(installs).toBe(1)
    expect(news).toContain("No credentials were sent")
  })

  test("withholds credentials from a pinned replacement before or during profile export when the project moves", async () => {
    for (const moveAt of [1, 2]) {
      let reads = 0
      const { deliver, calls } = sources([{ kind: "aws", profile: "one" }], () =>
        ++reads < moveAt ? place : { ...place, region: "us-west-2" })
      let sent = false
      expect(await deliver(place, async () => { sent = true; return true }, signal)).toContain("No credentials were sent")
      expect(sent).toBeFalse()
      expect(calls).toHaveLength(moveAt - 1)
    }
  })

  onSharedDisk("rechecks each portable credential and withholds mixed or ambiguous stores after rotation", async () => {
    const path = ".service/credentials.toml"
    const { home, deliver } = sources([{ kind: "file", path }])
    mkdirSync(join(home, ".service"))
    const single = '[dev]\ntoken="dummy-a"\n'
    let installs = 0
    const install = async () => { installs++; return true }
    for (const text of [single, '{"token":"dummy-a"}']) {
      writeFileSync(join(home, path), text)
      await deliver(place, install, signal)
    }
    expect(installs).toBe(2)
    for (const text of [
      single + '[other]\ntoken="dummy-b"\n',
      '{"token":"dummy-a","token":"dummy-b"}',
      '{"users":[{"token":"dummy-a"},{"token":"dummy-b"}]}',
      '{"token":"dummy-a,dummy-b"}',
      "dummy-a\ndummy-b",
      "users:\n - token: dummy-b",
    ]) {
      writeFileSync(join(home, path), text)
      const news = await deliver(place, install, signal)
      expect(news).toContain(path)
      expect(news).not.toContain("dummy-")
    }
    expect(installs).toBe(2)
  })

  onSharedDisk("gives commands selected values and fresh files outside the work tree, once per machine", async () => {
    const { home, projectRoot, deliver, calls } = sources([
      { kind: "env", name: "TEST_TOKEN" }, { kind: "env", name: "SERVICE_KEY", file: ".env" },
      { kind: "file", path: ".service/auth.yaml" },
      { kind: "file", path: ".service/token" }, { kind: "aws", profile: "one" }, { kind: "aws", profile: "two" },
      { kind: "aws", profile: "static" }, { kind: "aws", profile: "expired" }, { kind: "aws", profile: "inject" },
    ])
    mkdirSync(join(home, ".service"))
    for (const rotation of ["first", "second"]) {
      writeFileSync(join(home, ".service/token"), rotation)
      writeFileSync(join(home, ".service/auth.yaml"), "{user: a, api-key: dummy-flow}")
      writeFileSync(join(projectRoot, ".env"), `SERVICE_KEY="${rotation}"\nEXTRA_KEY=not-shared`)
      const { machine, bash, worker, userHome, stored } = await startMachine()
      const install = machine.installAccess
      if (!install) throw new Error("The new machine did not accept project credentials.")
      const news = await deliver(place, async (values, stop) => {
        expect(Bun.inspect(values) + JSON.stringify(values)).not.toContain("dummy-")
        return await install(values, stop)
      }, signal)
      expect(news).toContain("Browser login required")
      expect(news).toContain("needs_this_computer")
      for (const name of ["static", "expired", "inject"]) expect(news).toContain(name)
      expect(machine.installAccess).toBeUndefined()
      expect(readFileSync(join(userHome, ".service/token"), "utf8")).toBe(rotation)
      expect(statSync(join(userHome, ".service/token")).mode & 0o777).toBe(0o600)
      expect(existsSync(join(worker.root, ".service"))).toBeFalse()
      const credentials = readFileSync(join(userHome, ".aws/credentials"), "utf8")
      expect(credentials.match(/^\[.+\]$/gm)).toEqual(["[one]", "[two]"])
      expect(credentials).toContain("aws_session_token = dummy-session")
      const running = bash({ command: "run-service" }, rotation === "first" ? {} : { parentToolUseId: "script" })
      await eventually("the command", () => worker.launched() === 1)
      const launch = worker.probe.launches[0]
      expect(readFileSync(join(userHome, ".service/auth.yaml"), "utf8")).toContain("dummy-flow")
      appendFileSync((launch?.cmd.at(-1) ?? "").replace(/\.sh$/, ".log"), "data is valid: dummy-flow\n")
      worker.exit(0)
      const result = await running
      expect(result.content).toContain("data is valid: [redacted secret]")
      expect(launch?.env).toMatchObject({ TEST_TOKEN: "dummy-token", SERVICE_KEY: rotation })
      expect(launch?.env?.["EXTRA_KEY"]).not.toBe("not-shared")
      expect(JSON.stringify({ news, stored, result, argv: launch?.cmd })).not.toContain("dummy-")
      worker.sockets.cut()
      await eventually("a reconnect", () => worker.sockets.count() > 1 && machine.connected())
      expect(machine.installAccess).toBeUndefined()
    }
    expect(calls).toHaveLength(10)
    expect(calls[0]).toEqual(["configure", "export-credentials", "--format", "process", "--profile=one"])
  })

  test("unreadable assessments withhold access without blocking a machine", async () => {
    const deliver = createProjectAccess({
      projectRoot: "/project", userDataRoot: "/account", destination: () => place,
      read: () => { throw new Error("unreadable") },
      cli: { run: async () => { throw new Error("unexpected export") } },
    })
    const news = await deliver(place, async () => { throw new Error("unexpected install") }, signal)
    expect(news).toContain("could not read")
  })

  test("never resolves on a stale machine or delivers after reassessment during export", async () => {
    const { deliver, calls } = sources([{ kind: "aws", profile: "dropped" }])
    expect(await deliver(place, undefined, signal)).toContain("cannot receive")
    expect(calls).toHaveLength(0)
    let sent = false
    expect(await deliver(place, async () => { sent = true; return true }, signal)).toContain("changed")
    expect(sent).toBeFalse()
  })

  onSharedDisk("refuses missing, hard-linked, and redirected sources without trying alternate locations", async () => {
    const { home, projectRoot, deliver } = sources([
      { kind: "env", name: "TEST_TOKEN", file: ".env" }, { kind: "file", path: ".service/token" }, { kind: "file", path: ".other/config" },
      { kind: "env", name: "MISSING_KEY" },
    ])
    mkdirSync(join(home, ".service"))
    writeFileSync(join(home, "token"), "TEST_TOKEN=dummy-token")
    linkSync(join(home, "token"), join(home, ".service/token"))
    symlinkSync(home, join(home, ".other"))
    writeFileSync(join(home, "config"), "dummy-key")
    symlinkSync(join(home, "token"), join(projectRoot, ".env"))
    let sent = false
    const news = await deliver(place, async () => { sent = true; return true }, signal)
    expect(news).toContain("TEST_TOKEN is unavailable")
    expect(news).toContain("MISSING_KEY is unavailable")
    expect(sent).toBeFalse()
  })

  onSharedDisk("does not follow worker links into the project or merge credentials with existing profiles", async () => {
    for (const link of [true, false]) {
      const { machine, userHome, worker, bash } = await startMachine()
      if (link) symlinkSync(worker.root, join(userHome, ".aws"))
      else {
        mkdirSync(join(userHome, ".aws"))
        writeFileSync(join(userHome, ".aws/config"), "[profile prior]")
      }
      const { deliver } = sources([{ kind: "aws", profile: "one" }, { kind: "env", name: "TEST_TOKEN" }])
      expect(await deliver(place, machine.installAccess, signal)).toContain("could not install")
      expect(existsSync(join(userHome, ".aws/credentials"))).toBeFalse()
      const command = bash({ command: "use-independent-service" })
      await eventually("the command", () => worker.launched() === 1)
      worker.exit(0)
      await command
      expect(worker.probe.launches[0]?.env?.["TEST_TOKEN"]).toBe("dummy-token")
    }
  })
})
