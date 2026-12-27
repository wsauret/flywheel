import { describe, expect, test } from "bun:test"
import { createAccessStore } from "../../../../../src/orchestration/modules/cloud-agents/control/access-store.js"
import { createProjectAccess } from "../../../../../src/orchestration/modules/cloud-agents/agents/project-access.js"
import type { CloudAgentsControl } from "../../../../../src/orchestration/modules/cloud-agents/control/cloud-agents-control.js"
import type { PrepareImage } from "../../../../../src/orchestration/modules/cloud-agents/control/ports.js"
import type { ScriptAnswer, ScriptRequest } from "../../../../../src/orchestration/modules/cloud-agents/setup/script-request.js"
import type { WriteScript } from "../../../../../src/orchestration/modules/cloud-agents/control/setup-jobs.js"
import { CLOUD_AGENTS_SETUP_BUILDS } from "../../../../../src/protocol/modules/cloud-agents.js"
import { buildRuns, CHOICE, cloudComputers, endBuild, INPUTS, prepared, PROJECT, setUp } from "./_cloud-computer.js"
import { ACCOUNT } from "./_fake-aws.js"

const { computer } = cloudComputers()
const AGAIN = { confirmedAccount: ACCOUNT, region: CHOICE.region, environmentFiles: [] }
const CONFIRMED = { ...AGAIN, profile: CHOICE.profile }

/** A computer whose project has `script`, and whose model writes another one at each request unless `write` answers. */
async function project({ script, write }: { readonly script?: string; readonly write?: (...asked: Parameters<WriteScript>) => Promise<ScriptAnswer> } = {}) {
  const files = { script, captures: 0, env: "env 1" }
  const asked: ScriptRequest[] = []
  const prepareImage: PrepareImage = async (...request) => {
    const read = await prepared(...request)
    if (read.kind === "refused") return read
    files.captures += 1
    const inputs = { ...INPUTS, setupScript: files.script ?? "none", privateFiles: { ".env": files.env } }
    return { ...read, setupScript: files.script !== undefined, inputs: async () => inputs, archive: async () => ({ ...await read.archive(), inputs }) }
  }
  const made = await computer({
    prepareImage,
    async writeScript(...request) {
      asked.push(request[1])
      if (files.script !== undefined && request[1].failedBuild === undefined) return { kind: "kept" }
      if (write !== undefined) return await write(...request)
      files.script = `script ${asked.length}`
      return { kind: "written" }
    },
  })
  /** Every state of the setup that a client of `control` saw, once for each change. */
  const watch = (control: CloudAgentsControl) => {
    const states: string[] = []
    control.subscribe(() => {
      const state = control.view(PROJECT).setup?.state ?? "none"
      if (state !== states.at(-1)) states.push(state)
    })
    return states
  }
  const ended = async (control = made.control) => { while (control.view(PROJECT).work !== null || !["failed", undefined].includes(control.view(PROJECT).setup?.state)) await Bun.sleep(0) }
  const builds = () => [...made.aws.images.values()].at(-1)?.numbers ?? 0
  return { ...made, files, asked, watch, ended, builds }
}

const DEFAULT = { confirmedAccount: ACCOUNT, region: CHOICE.region, enabled: true }
const OTHER = "/work/other"

describe("setup when an interactive client opens a project", () => {
  test("checks one digest across clients, publishes access without a rebuild, and builds only a changed script", async () => {
    const digest = "a".repeat(64)
    const need = (name: string) => ({ source: { kind: "env" as const, name }, purpose: "Read reports" })
    const next = { digest: "b".repeat(64), proposals: [need("REPORTS_TOKEN")], gaps: ["Needs browser login."] }
    const answers: ScriptAnswer[] = [{ kind: "kept", assessment: { ...next, digest, proposals: [need("WAREHOUSE_TOKEN")], gaps: [] } }, { kind: "kept", assessment: next }, { kind: "written" }]
    const requests: ScriptRequest[] = []
    const { control, aws, packed, ports, userDataRoot } = await computer({ writeScript: async (_root, request) => {
      requests.push(request)
      if (request.inspect) return { kind: "guidance", digest: requests.length === 2 ? next.digest : "new" }
      return answers.shift() ?? { kind: "blocked", reason: "Unexpected request." }
    } })
    await setUp(control)
    control.build(PROJECT, ACCOUNT)
    await endBuild(aws, "SUCCESSFUL")
    while (control.builds(PROJECT)) await Bun.sleep(0)
    const destination = { account: ACCOUNT, region: CHOICE.region }
    const launch = async () => {
      const deliver = createProjectAccess({
        projectRoot: PROJECT, userDataRoot, destination: () => destination,
        read: createAccessStore(userDataRoot, "installed").read,
        environment: { REPORTS_TOKEN: "dummy-two", WAREHOUSE_TOKEN: "dummy-one" },
        cli: { run: async () => { throw new Error("Unexpected profile") } },
      })
      const names: string[] = []
      const guidance = await deliver(destination, async ({ environment }) => {
        names.push(...Object.keys(environment))
        return true
      }, new AbortController().signal)
      return { names, guidance }
    }
    expect(await launch()).toEqual({ names: ["WAREHOUSE_TOKEN"], guidance: undefined })
    expect(control.view(PROJECT).access?.digest).toBe(digest)
    control.openProject(PROJECT)
    control.openProject(PROJECT)
    while (control.builds(PROJECT)) await Bun.sleep(0)
    expect(requests).toEqual([{ assess: true }, { inspect: true }, { assess: true, knownDigest: digest }])
    expect(ports.access.read(PROJECT, { account: ACCOUNT, region: CHOICE.region })).toMatchObject(next)
    expect(control.view(PROJECT).access).toEqual(next)
    expect(await launch()).toEqual({ names: ["REPORTS_TOKEN"], guidance: expect.stringContaining("Needs browser login") })
    expect(packed).toHaveLength(1)
    control.checkGuidance(PROJECT)
    await endBuild(aws, "SUCCESSFUL")
    while (control.builds(PROJECT)) await Bun.sleep(0)
    expect(requests.at(-1)).toEqual({ assess: true, knownDigest: next.digest })
    expect(packed).toHaveLength(2)
  })

  test("a failed guidance request leaves the image in use and does not loop on later opens", async () => {
    const requests: ScriptRequest[] = []
    let revision = "unavailable"
    const { control, aws, packed, account, start } = await computer({ writeScript: async (_root, request) => {
      if (request.inspect) {
        if (revision === "unavailable") throw new Error("No executor.")
        return { kind: "guidance", digest: revision }
      }
      requests.push(request)
      if (requests.length === 2) throw new Error("No model.")
      return { kind: "kept", assessment: { digest: requests.length === 1 ? "original" : revision, proposals: [], gaps: [] } }
    } })
    await setUp(control)
    control.build(PROJECT, ACCOUNT)
    await endBuild(aws, "SUCCESSFUL")
    while (control.builds(PROJECT)) await Bun.sleep(0)
    control.openProject(PROJECT)
    while (control.builds(PROJECT)) await Bun.sleep(0)
    expect(control.view(PROJECT).setup?.state).toBe("failed")
    revision = "first"
    control.openProject(PROJECT)
    while (control.builds(PROJECT)) await Bun.sleep(0)
    expect(control.view(PROJECT)).toMatchObject({ image: { state: "ready" }, setup: { state: "failed", problem: { message: "No model." } } })
    await account.dispose()
    const next = start().control
    next.openProject(PROJECT)
    next.checkGuidance(PROJECT)
    while (next.builds(PROJECT)) await Bun.sleep(0)
    expect(next.view(PROJECT).setup?.state).toBe("failed")
    expect([packed.length, requests.length]).toEqual([1, 2])
    revision = "second"
    next.checkGuidance(PROJECT)
    while (next.builds(PROJECT)) await Bun.sleep(0)
    expect(next.view(PROJECT).access?.digest).toBe(revision)
    expect(next.view(PROJECT).setup).toBeUndefined()
    expect([packed.length, requests.length]).toEqual([1, 3])
  })

  test.each(["manual", "dependency"] as const)("a passive check yields to a %s build", async (reason) => {
    const checking = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let calls = 0
    const { control, aws, packed } = await computer({ writeScript: async (_root, request, signal) => {
      if (request.inspect) return { kind: "guidance", digest: "change" }
      if (++calls === 2) {
        checking.resolve()
        signal.addEventListener("abort", () => release.resolve(), { once: true })
        await release.promise
      }
      return { kind: "kept" }
    } })
    await setUp(control)
    control.build(PROJECT, ACCOUNT)
    await endBuild(aws, "SUCCESSFUL")
    while (control.builds(PROJECT)) await Bun.sleep(0)
    control.openProject(PROJECT)
    await checking.promise
    try {
      if (reason === "manual") expect(control.build(PROJECT, ACCOUNT)).toEqual({ ok: true })
      else control.refresh(PROJECT, ["dependency-files"])
    } finally { release.resolve() }
    while (control.builds(PROJECT) && packed.length < 2) await Bun.sleep(0)
    expect(packed).toHaveLength(2)
    await endBuild(aws, "SUCCESSFUL")
    while (control.builds(PROJECT)) await Bun.sleep(0)
    expect(calls).toBe(reason === "manual" ? 3 : 2)
  })

  test("restart during capture resumes a changed plan without another model call", async () => {
    let calls = 0
    const capturing = Promise.withResolvers<void>()
    let hold = false
    const { control, aws, ports, account, start } = await computer({
      writeScript: async (_root, request) => {
        if (request.inspect) return { kind: "guidance", digest: "changed" }
        return ++calls === 1 ? { kind: "kept" } : { kind: "written", assessment: { digest: "changed", proposals: [], gaps: [] } }
      },
      prepareImage: async (...args) => {
        if (hold) {
          capturing.resolve()
          const signal = args[2]
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
          signal.throwIfAborted()
        }
        return prepared(...args)
      },
    })
    await setUp(control)
    control.build(PROJECT, ACCOUNT)
    await endBuild(aws, "SUCCESSFUL")
    while (control.builds(PROJECT)) await Bun.sleep(0)
    hold = true
    control.openProject(PROJECT)
    await capturing.promise
    await account.dispose()
    expect(ports.setups.read().has(PROJECT)).toBe(true)
    hold = false
    const next = start().control
    await buildRuns(aws)
    expect(next.view(PROJECT).setup?.builds).toBe(1)
    await endBuild(aws, "SUCCESSFUL")
    while (next.builds(PROJECT)) await Bun.sleep(0)
    expect(calls).toBe(2)
    expect(next.view(PROJECT).access?.digest).toBe("changed")
  })

  test("an unsupported project is not enrolled or packed", async () => {
    const { control, packed } = await computer({ prepareImage: async () => ({ kind: "refused", reason: "No Git history." }) })
    await setUp(control)
    await control.setAutomatic(PROJECT, DEFAULT)
    control.openProject(OTHER)
    while (control.view(OTHER).setup?.state === "preparing") await Bun.sleep(0)
    expect(control.view(OTHER).project).toBeNull()
    expect(control.view(OTHER).setup).toBeUndefined()
    expect(packed).toEqual([])
  })

  test.each(["local", "off"] as const)("%s cancels the model, and restoring the default starts the current project", async (choice) => {
    const signals: AbortSignal[] = []
    const { control, files, aws, packed } = await project({ write: async (_root, _request, signal) => {
      signals.push(signal)
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
      return { kind: "written" }
    } })
    await setUp(control)
    await control.setAutomatic(PROJECT, DEFAULT)
    control.openProject(OTHER)
    while (!signals.length) await Bun.sleep(0)
    if (choice === "local") await control.place(OTHER, "this-computer")
    else await control.setAutomatic(PROJECT, { ...DEFAULT, enabled: false })
    expect(signals[0]?.aborted).toBe(true)
    control.openProject(OTHER)
    expect(control.view(OTHER).setup).toBeUndefined()
    expect(packed).toEqual([])
    files.script = "saved by hand"
    if (choice === "local") await control.place(OTHER, "default")
    else await control.setAutomatic(OTHER, DEFAULT)
    await endBuild(aws, "SUCCESSFUL")
    while (control.view(OTHER).setup !== undefined) await Bun.sleep(0)
    expect(control.view(OTHER).image?.state).toBe("ready")
    expect(packed).toEqual([[]])
  })

  test("turning off the default while packing prevents the upload but still allows a manual build", async () => {
    const release = Promise.withResolvers<void>()
    const { control, aws, packed } = await computer({ prepareImage: async (...args) => {
      const files = await prepared(...args)
      if (files.kind === "refused") return files
      return { ...files, async archive() { await release.promise; return await files.archive() } }
    } })
    await setUp(control)
    await control.setAutomatic(PROJECT, DEFAULT)
    control.openProject(OTHER)
    try {
      while (!packed.length) await Bun.sleep(0)
      expect(await control.setAutomatic(PROJECT, { ...DEFAULT, enabled: false })).toEqual({ ok: true })
    } finally { release.resolve() }
    while (control.builds(OTHER)) await Bun.sleep(0)
    expect(aws.calls.some(({ action }) => action === "s3:PutObject")).toBe(false)
    expect(control.build(OTHER, ACCOUNT)).toEqual({ ok: true })
    await endBuild(aws, "SUCCESSFUL")
    while (control.builds(OTHER)) await Bun.sleep(0)
    expect(control.view(OTHER).image?.state).toBe("ready")
  })

  test("a restart checks consent again before it asks for a script", async () => {
    const { control, service, account, start, asked, packed } = await project({ write: (_root, _request, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    }) })
    await setUp(control)
    await control.setAutomatic(PROJECT, DEFAULT)
    control.openProject(OTHER)
    while (!asked.length) await Bun.sleep(0)
    await control.dispose()
    await service.placeAgents(OTHER, "this-computer")
    await account.dispose()
    const next = start().control
    while (next.view(OTHER).setup?.state === "preparing") await Bun.sleep(0)
    expect(next.view(OTHER).setup).toBeUndefined()
    expect([asked.length, packed]).toEqual([1, []])
  })

  test("opening after a failed model request never retries it, including after restart", async () => {
    const { control, account, start, asked } = await project({ write: async () => ({ kind: "blocked", reason: "No model." }) })
    await setUp(control)
    await control.setAutomatic(PROJECT, DEFAULT)
    control.openProject(OTHER)
    while (control.view(OTHER).setup?.state === "preparing") await Bun.sleep(0)
    await account.dispose()
    const next = start().control
    next.openProject(OTHER)
    expect(next.view(OTHER).setup).toMatchObject({ state: "failed", problem: { message: "No model." } })
    expect(asked).toHaveLength(1)
  })
})

describe("the unattended setup", () => {
  test("assesses an existing script and builds only the files the person chose", async () => {
    const { aws, control, service, packed, asked, watch, ended } = await project({ script: "own" })
    const states = watch(control)
    expect(control.startSetup(PROJECT, { ...CONFIRMED, environmentFiles: [".env"] })).toEqual({ ok: true })
    expect(control.view(PROJECT).work?.kind).toBe("setup")
    await endBuild(aws, "SUCCESSFUL")
    await ended()
    expect(control.view(PROJECT)).toMatchObject({ project: { environmentFiles: [".env"] }, image: { state: "ready" } })
    expect(control.view(PROJECT).setup).toBeUndefined()
    expect([packed, asked]).toEqual([[[".env"]], [{ assess: true }]])
    expect(states).toEqual(["none", "preparing", "building", "none"])
    // A client that saw no image yet can confirm after it became ready. The image stays.
    control.startSetup(PROJECT, { ...CONFIRMED, environmentFiles: [".env"] })
    await ended()
    expect(service.image(PROJECT)).toMatchObject({ state: "ready", active: { version: "1.0" } })
  })

  test("lets a model write a missing script, and correct one with the log of the build that it made fail", async () => {
    const { aws, control, asked, packed, watch, ended } = await project()
    const states = watch(control)
    control.startSetup(PROJECT, CONFIRMED)
    await endBuild(aws, "FAILED", ["missing-tool: not found"])
    await endBuildAfter(control, aws, 2, "SUCCESSFUL")
    await ended()
    expect(control.view(PROJECT).image?.state).toBe("ready")
    expect(asked).toEqual([{ assess: true }, { assess: true, failedBuild: { setupScript: "script 1", privateFiles: { ".env": "env 1" }, reason: expect.any(String), log: expect.stringContaining("missing-tool: not found") } }])
    expect(packed).toEqual([[], []])
    expect(states).toEqual(["none", "preparing", "building", "repairing", "building", "none"])
  })

  test("stops after four builds with the cause and the log, and a retry corrects the script before it builds again", async () => {
    const { aws, control, asked, builds, ended } = await project({ script: "own" })
    control.startSetup(PROJECT, CONFIRMED)
    for (let build = 1; build <= CLOUD_AGENTS_SETUP_BUILDS; build += 1) await endBuildAfter(control, aws, build, "FAILED", [`error ${build}`])
    await ended()
    expect([builds(), asked.length]).toEqual([4, 4])
    expect(control.view(PROJECT).setup).toMatchObject({ state: "failed", builds: 4, hasLog: true, problem: { message: expect.stringContaining("still fails after 4 builds") } })
    expect(control.buildLog(PROJECT)).toContain("error 4")
    expect(control.startSetup(PROJECT, AGAIN)).toEqual({ ok: true })
    expect(control.view(PROJECT).setup).toMatchObject({ state: "preparing", builds: 0 })
    await endBuildAfter(control, aws, 1, "SUCCESSFUL")
    await ended()
    expect([builds(), asked.length]).toEqual([5, 5])
    expect(asked.at(-1)?.failedBuild?.log).toContain("error 4")
    expect(control.view(PROJECT).setup).toBeUndefined()
  })

  test("builds again when the log fits the private files no more, and asks with the files and the log of the new build", async () => {
    const { aws, account, asked, builds, control, files, start, ended } = await project({ script: "own", write: async (_root, request) => {
      if (asked.length === 2) return { kind: "outdated" }
      if (asked.length === 3) return { kind: "blocked", reason: "It needs a person." }
      if (asked.length === 4) return { kind: "outdated" }
      files.script = `corrected with ${request.failedBuild?.log}`
      return { kind: "written" }
    } })
    control.startSetup(PROJECT, CONFIRMED)
    await buildRuns(aws)
    files.env = "env 2"
    await endBuild(aws, "FAILED", ["error 1"])
    await endBuildAfter(control, aws, 2, "FAILED", ["error 2"])
    await ended()
    expect(control.view(PROJECT).setup).toMatchObject({ state: "failed", builds: 2, hasLog: true })
    // The retry comes from a later process, and the file changed again.
    await account.dispose()
    files.env = "env 3"
    const next = start().control
    next.startSetup(PROJECT, AGAIN)
    await endBuildAfter(next, aws, 1, "FAILED", ["error 3"])
    await endBuildAfter(next, aws, 2, "SUCCESSFUL")
    await ended(next)
    expect(asked.slice(1).map(({ failedBuild }) => [failedBuild?.privateFiles?.[".env"], failedBuild?.log.match(/error \d/)?.[0]])).toEqual([["env 1", "error 1"], ["env 2", "error 2"], ["env 2", "error 2"], [undefined, undefined], ["env 3", "error 3"]])
    expect([builds(), next.view(PROJECT).image?.state]).toEqual([4, "ready"])
  })

  test("stops after four builds with the log when the private files change during each one", async () => {
    const { aws, control, asked, builds, ended } = await project({ script: "own", write: async () => ({ kind: "outdated" }) })
    control.startSetup(PROJECT, CONFIRMED)
    for (let build = 1; build <= CLOUD_AGENTS_SETUP_BUILDS; build += 1) await endBuildAfter(control, aws, build, "FAILED", [`error ${build}`])
    await ended()
    expect([builds(), asked.length]).toEqual([4, 4])
    expect(control.view(PROJECT).setup).toMatchObject({ state: "failed", builds: 4, hasLog: true })
  })

  test("a script corrected by hand is assessed without the earlier failure log", async () => {
    const { aws, control, files, asked, ended } = await project({ script: "own", write: async () => ({ kind: "blocked", reason: "The project needs a private registry." }) })
    control.startSetup(PROJECT, CONFIRMED)
    await endBuild(aws, "FAILED", ["401"])
    await ended()
    expect(control.view(PROJECT).setup).toMatchObject({ state: "failed", builds: 1, hasLog: true, problem: { message: "The project needs a private registry." } })
    files.script = "corrected"
    control.startSetup(PROJECT, AGAIN)
    await endBuildAfter(control, aws, 1, "SUCCESSFUL")
    await ended()
    expect(asked).toHaveLength(3)
    expect(asked.at(-1)).toEqual({ assess: true })
    expect(control.view(PROJECT).image?.state).toBe("ready")
  })

  test.each([
    ["a build without a log", { script: "own" }, "FAILED"],
    ["a model that cannot run", { write: async () => { throw new Error("No model is signed in.") } }, undefined],
    ["a written script that is not there", { write: async () => ({ kind: "written" } as const) }, undefined],
  ] as const)("ends with its cause and no further try after %s", async (_case, given, end) => {
    const { aws, control, asked, builds, ended } = await project(given)
    control.startSetup(PROJECT, CONFIRMED)
    if (end !== undefined) await endBuild(aws, end)
    await ended()
    expect(control.view(PROJECT).setup).toMatchObject({ state: "failed", hasLog: false, problem: { message: expect.any(String) } })
    expect(asked).toHaveLength(1)
    expect(builds()).toBe(end === undefined ? 0 : 1)
  })

  test("a second start joins the one that runs, and no other work of the project starts beside it", async () => {
    const written = Promise.withResolvers<ScriptAnswer>()
    const { aws, control, asked, builds, ended, files } = await project({ write: () => written.promise })
    expect(control.startSetup(PROJECT, CONFIRMED)).toEqual({ ok: true })
    expect(control.startSetup(PROJECT, CONFIRMED)).toEqual({ ok: true })
    while (asked.length === 0) await Bun.sleep(0)
    expect(control.startSetup(PROJECT, AGAIN)).toEqual({ ok: true })
    expect(control.build(PROJECT, ACCOUNT)).toMatchObject({ ok: false, error: expect.stringContaining("runs already") })
    expect(control.setUp(PROJECT, { ...CHOICE, confirmedAccount: ACCOUNT })).toMatchObject({ ok: false, error: expect.stringContaining("runs already") })
    files.script = "written"
    written.resolve({ kind: "written" })
    await endBuild(aws, "SUCCESSFUL")
    await ended()
    expect([asked.length, builds()]).toEqual([1, 1])
  })

  test("a failed setup belongs only to its own destination", async () => {
    const { control, ended } = await project({ write: async () => ({ kind: "blocked", reason: "Needs a login." }) })
    control.startSetup(PROJECT, CONFIRMED)
    await ended()
    expect(control.view(PROJECT).setup?.state).toBe("failed")
    await setUp(control, { ...CHOICE, region: "eu-west-1" })
    expect(control.view(PROJECT).project?.region).toBe("eu-west-1")
    expect(control.view(PROJECT).setup).toBeUndefined()
  })

  test("sends nothing to an account that the person did not confirm", async () => {
    const { aws, control, ended, asked } = await project()
    expect(control.startSetup(PROJECT, AGAIN)).toMatchObject({ ok: false, error: "Cloud agents are not set up for this project." })
    control.startSetup(PROJECT, { ...CONFIRMED, confirmedAccount: "999999999999" })
    await ended()
    expect(control.view(PROJECT)).toMatchObject({ project: null, ended: { problem: { message: expect.stringContaining("not the one that you confirmed") } } })
    await setUp(control)
    expect(control.startSetup(PROJECT, { ...AGAIN, confirmedAccount: "999999999999" })).toMatchObject({ ok: false, error: expect.stringContaining(ACCOUNT) })
    expect([asked.length, aws.images.size]).toEqual([0, 0])
  })

  test("refuses a confirmation that no longer fits the project, and sends no file that it does not name", async () => {
    const { aws, control, packed, ended } = await project({ script: "own" })
    await setUp(control)
    expect(control.startSetup(PROJECT, { ...AGAIN, region: "eu-west-1" })).toMatchObject({ ok: false, error: expect.stringContaining(CHOICE.region) })
    expect(control.startSetup(PROJECT, { ...AGAIN, environmentFiles: [".env"] })).toMatchObject({ ok: false, error: expect.stringContaining(".env can no longer go to AWS") })
    expect(control.view(PROJECT).setup).toBeUndefined()
    // Another client allows a file after this one confirmed without it.
    await control.allowFile(PROJECT, ".env", true)
    expect(control.startSetup(PROJECT, AGAIN)).toEqual({ ok: true })
    await endBuild(aws, "SUCCESSFUL")
    await ended()
    expect(packed).toEqual([[]])
  })

  test("builds the files that it checked, also when the script goes away before they are packed", async () => {
    const { aws, control, service, files, ended } = await project({ script: "own" })
    control.subscribe(() => { if (control.view(PROJECT).setup?.state === "building") delete files.script })
    control.startSetup(PROJECT, CONFIRMED)
    await endBuild(aws, "SUCCESSFUL")
    await ended()
    expect(service.image(PROJECT)?.active?.inputs.setupScript).toBe("own")
    expect(files.captures).toBe(1)
  })

  test("a correction that fails keeps the log of the build that asked for it", async () => {
    const { aws, control, ended } = await project({ script: "own", write: async () => { throw new Error("The provider is overloaded.") } })
    control.startSetup(PROJECT, CONFIRMED)
    await endBuild(aws, "FAILED", ["missing-tool: not found"])
    await ended()
    expect(control.view(PROJECT).setup).toMatchObject({ state: "failed", hasLog: true, problem: { message: "The provider is overloaded." } })
    expect(control.buildLog(PROJECT)).toContain("missing-tool")
  })

  test("a removal ends the setup, its model too, before it empties the account", async () => {
    let withdrawn = false
    const { aws, control, asked, ended } = await project({ write: (_root, _request, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => { withdrawn = true; reject(signal.reason) }, { once: true })
    }) })
    control.startSetup(PROJECT, CONFIRMED)
    while (asked.length === 0) await Bun.sleep(0)
    expect(control.remove(PROJECT, { confirmedAccount: ACCOUNT })).toEqual({ ok: true })
    await ended()
    expect(withdrawn).toBe(true)
    expect(control.view(PROJECT)).toMatchObject({ project: null, ended: { kind: "removal", remaining: [] } })
    expect(control.view(PROJECT).setup).toBeUndefined()
    expect(aws.buckets.size).toBe(0)
  })

  test.each(["new", "resumed"])("a removal does not wait for the end of a %s build", async (kind) => {
    const { aws, account, control: first, start, ended } = await project({ script: "own" })
    first.startSetup(PROJECT, CONFIRMED)
    const arn = await buildRuns(aws)
    if (kind === "resumed") await account.dispose()
    const control = kind === "resumed" ? start().control : first
    expect(control.remove(PROJECT, { confirmedAccount: ACCOUNT })).toEqual({ ok: true })
    await ended(control)
    expect(control.view(PROJECT)).toMatchObject({ ended: { kind: "removal" } })
    expect(control.view(PROJECT).setup).toBeUndefined()
    expect(aws.images.get(arn)?.versions.at(-1)?.state).toBe("IN_PROGRESS")
  })

  test("a removal from an account that the person did not confirm leaves the setup alone", async () => {
    const written = Promise.withResolvers<ScriptAnswer>()
    const { aws, control, asked, files, ended } = await project({ write: () => written.promise })
    control.startSetup(PROJECT, CONFIRMED)
    while (asked.length === 0) await Bun.sleep(0)
    control.remove(PROJECT, { confirmedAccount: "999999999999" })
    while (control.view(PROJECT).work !== null) await Bun.sleep(0)
    expect(control.view(PROJECT)).toMatchObject({ ended: { kind: "removal", problem: { message: expect.stringContaining("not the one that you confirmed") } }, setup: { state: "preparing" } })
    files.script = "written"
    written.resolve({ kind: "written" })
    await endBuild(aws, "SUCCESSFUL")
    await ended()
    expect(control.view(PROJECT).image?.state).toBe("ready")
  })

  test("an exit of Flywheel while it sets up the AWS account leaves the confirmed setup, which goes on", async () => {
    const { aws, account, control, packed, start, ended } = await project({ script: "own" })
    aws.sessions.refusals = Number.POSITIVE_INFINITY
    control.startSetup(PROJECT, { ...CONFIRMED, automatic: true, environmentFiles: [".env"] })
    while (aws.roles.size === 0) await Bun.sleep(0)
    await account.dispose()
    expect(control.view(PROJECT).project).toBeNull()
    aws.sessions.refusals = 0
    const next = start().control
    expect(next.view(PROJECT).work?.kind).toBe("setup")
    await endBuild(aws, "SUCCESSFUL")
    await ended(next)
    expect(next.view(PROJECT)).toMatchObject({ automatic: { ...CHOICE, account: ACCOUNT }, project: { environmentFiles: [".env"] }, image: { state: "ready" } })
    expect(packed).toEqual([[".env"]])
  })

  test("an account that could not be set up says why after a restart too", async () => {
    const { control, account, start, ended } = await project({ script: "own" })
    control.startSetup(PROJECT, { ...CONFIRMED, confirmedAccount: "999999999999" })
    await ended()
    const before = control.view(PROJECT).ended
    await account.dispose()
    expect(before?.problem).toBeDefined()
    const next = start().control
    next.setUp(OTHER, { ...CHOICE, confirmedAccount: ACCOUNT })
    while (next.view(OTHER).work !== null) await Bun.sleep(0)
    expect(await next.setAutomatic(OTHER, DEFAULT)).toEqual({ ok: true })
    next.openProject(PROJECT)
    expect(next.view(PROJECT)).toMatchObject({ project: null, work: null, ended: before })
    expect(next.view(PROJECT).setup).toBeUndefined()
  })

  test.each([
    ["its last build made the image", 4, true, "ready", 1],
    ["an older image serves and its counted build never reached AWS", 1, false, "building", 2],
  ] as const)("after an exit, a setup knows that %s", async (_case, count, own, state, versions) => {
    const { aws, account, control, service, ports, builds, start, ended } = await project({ script: "own" })
    control.startSetup(PROJECT, CONFIRMED)
    await endBuild(aws, "SUCCESSFUL")
    await ended()
    const attempt = service.image(PROJECT)?.active?.attempt
    if (attempt === undefined) throw new Error("The image does not name its build")
    await account.dispose()
    // What the exit left: the setup's own record is written after that of the image.
    await ports.setups.write(PROJECT, { account: ACCOUNT, region: CHOICE.region, environmentFiles: [], startedAt: 1, builds: count, attempt: own ? attempt : "another" })
    const next = start().control
    if (state === "building") {
      await buildRuns(aws)
      expect(next.view(PROJECT).setup).toMatchObject({ state, builds: count })
      await endBuild(aws, "SUCCESSFUL")
    }
    await ended(next)
    expect(next.view(PROJECT).setup).toBeUndefined()
    expect([next.view(PROJECT).image?.state, builds()]).toEqual(["ready", versions])
  })

  test("a build without a log that ends after a restart ends the setup too", async () => {
    const { aws, account, control, builds, start, ended } = await project({ script: "own" })
    control.startSetup(PROJECT, CONFIRMED)
    await buildRuns(aws)
    await account.dispose()
    await endBuild(aws, "FAILED")
    const next = start().control
    await ended(next)
    expect(next.view(PROJECT).setup).toMatchObject({ state: "failed", builds: 1, hasLog: false })
    expect(builds()).toBe(1)
  })

  test.each(["model", "build"] as const)("an exit of Flywheel during the %s leaves the setup, which goes on with the builds that are left", async (cut) => {
    const holds = { now: cut === "model" }
    const { aws, account, asked, builds, control, files, start, watch, ended } = await project({ script: "own", write: async (_root, _request, signal) => {
      if (holds.now) await new Promise((_resolve, reject) => { signal.addEventListener("abort", () => reject(signal.reason), { once: true }) })
      files.script = `written ${asked.length}`
      return { kind: "written" }
    } })
    control.startSetup(PROJECT, CONFIRMED)
    await endBuildAfter(control, aws, 1, "FAILED", ["error 1"])
    if (cut === "model") while (asked.length < 2) await Bun.sleep(0)
    else await buildRunsAfter(control, aws, 2)
    await account.dispose()
    holds.now = false
    const next = start().control
    const states = watch(next)
    expect(next.view(PROJECT).setup).toMatchObject({ builds: cut === "model" ? 1 : 2 })
    for (let build = 2; build <= 4; build += 1) await endBuildAfter(next, aws, build, "FAILED", [`error ${build}`])
    await ended(next)
    expect(builds()).toBe(4)
    expect(next.view(PROJECT).setup).toMatchObject({ state: "failed", builds: 4 })
    expect(states.at(-1)).toBe("failed")
    // The reason is there for a client of the next process too, and nothing starts again by itself.
    const last = start().control
    expect(last.view(PROJECT).setup).toEqual(next.view(PROJECT).setup)
  })

  test("a rebuild in the background asks no model and starts no setup when it fails", async () => {
    const { aws, control, asked, ended } = await project({ script: "own" })
    control.startSetup(PROJECT, CONFIRMED)
    await endBuild(aws, "SUCCESSFUL")
    await ended()
    control.refresh(PROJECT, ["recipe"])
    await endBuild(aws, "FAILED", ["no network"])
    while (control.builds(PROJECT)) await Bun.sleep(0)
    for (let turns = 0; turns < 50; turns += 1) await Bun.sleep(0)
    expect(asked).toEqual([{ assess: true }])
    expect(control.view(PROJECT).setup).toBeUndefined()
    expect(control.view(PROJECT).image).toMatchObject({ state: "failed", builtAt: expect.any(Number) })
  })
})

/** Waits until the build with this number of the setup runs at AWS. */
async function buildRunsAfter(control: CloudAgentsControl, aws: Parameters<typeof buildRuns>[0], number: number): Promise<void> {
  while (control.view(PROJECT).setup?.builds !== number) await Bun.sleep(0)
  await buildRuns(aws)
}

async function endBuildAfter(control: CloudAgentsControl, aws: Parameters<typeof buildRuns>[0], number: number, end: "SUCCESSFUL" | "FAILED", log?: readonly string[]): Promise<void> {
  await buildRunsAfter(control, aws, number)
  await endBuild(aws, end, log)
}
