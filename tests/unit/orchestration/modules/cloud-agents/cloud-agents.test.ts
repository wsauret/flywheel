import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { Rpc } from "effect/rpc"
import { composeModuleServices } from "../../../../../src/infra/definitions/modules/module-service.js"
import type { NotificationEpisodeInput } from "../../../../../src/infra/substrate/events/notification-episode.js"
import { composeAccountModuleProtocolRuntimes } from "../../../../../src/orchestration/app-service/module-protocol-host.js"
import { type AccountChoice, createCloudMachinesAccountService } from "../../../../../src/orchestration/modules/cloud-agents/control/account-service.js"
import { BUILD_ROLE } from "../../../../../src/orchestration/modules/cloud-agents/account/account-objects.js"
import { createAwsCli, type AwsCli } from "../../../../../src/orchestration/modules/cloud-agents/aws/aws-cli.js"
import { cloudAgentsModule } from "../../../../../src/orchestration/modules/cloud-agents/module.js"
import { runCloudAgentsVerb } from "../../../../../src/orchestration/modules/cloud-agents/cli/verbs.js"
import { createCloudAgentsAccount, type CloudAgentsAccount } from "../../../../../src/orchestration/modules/cloud-agents/control/account-server.js"
import { type CloudAgentsControl, createCloudAgentsControl } from "../../../../../src/orchestration/modules/cloud-agents/control/cloud-agents-control.js"
import type { LiveMachines, PrepareImage } from "../../../../../src/orchestration/modules/cloud-agents/control/ports.js"
import { createCloudAgentsService } from "../../../../../src/orchestration/modules/cloud-agents/service.js"
import { createRuntimeConfigOwner } from "../../../../../src/orchestration/config/runtime-config-owner.js"
import type { CloudAgentsView } from "../../../../../src/protocol/modules/cloud-agents.js"
import { failedBuildView, runningView } from "../../../../fixtures/cloud-agents.js"
import { temporaryDirectories, testDirectories } from "../../../../helpers/directories.js"
import { fakeOwnedCommandRunner, ownedCommandResult } from "../../../../helpers/owned-command-fake.js"
import { ACCOUNT, fakeAws, REGION, signIn } from "./_fake-aws.js"

const temporary = temporaryDirectories()
const running: { dispose(): Promise<void> | void }[] = []
afterEach(async () => {
  for (const each of running.splice(0).toReversed()) await each.dispose()
  process.exitCode = 0
})

const PROJECT = "/work/app"
const CHOICE = { profile: "work", region: REGION }
const NO_MACHINES: LiveMachines = { of: () => [], today: () => [], subscribe: () => () => {} }
const INPUTS = { setupScript: "a", dependencyFiles: "b", recipe: "1", commit: "c", head: "head-1" }

/** The account service of one computer, before a fake AWS and with a project that has one environment file. */
async function computer(options: { readonly machines?: LiveMachines; readonly prepareImage?: PrepareImage; readonly setting?: AwsCli["setting"]; readonly cli?: AwsCli; readonly now?: () => number } = {}) {
  const aws = fakeAws()
  const config = await createRuntimeConfigOwner({ userDataRoot: temporary("cloud-agents-"), watch: false })
  running.push(config)
  const cli: AwsCli = options.cli ?? {
    run: async () => { throw new Error("the AWS CLI does not run") },
    profiles: async () => ["other", "work"],
    setting: options.setting ?? (async (name) => name === "region" ? REGION : undefined),
    signInOf: async (profile) => ({ profile, command: ["aws", "sso", "login", "--profile", profile] }),
    signIn: async () => undefined,
  }
  const service = createCloudMachinesAccountService({
    userDataRoot: temporary("cloud-agents-data-"), lane: "installed", config, cli, launcher: { spawnOwned: () => { throw new Error("no program starts") } },
    signIn: () => signIn(), fetch: aws.fetch, openBucket: aws.openBucket, sleep: async (_ms, signal) => { await Bun.sleep(0); signal.throwIfAborted() },
  })
  const packed: (readonly string[])[] = []
  const prepareImage: PrepareImage = options.prepareImage ?? (async (_root, allowed) => ({
    kind: "prepared", files: 12, bytes: 2_048, setupScript: true, environmentFiles: [".env"],
    inputs: async () => INPUTS, [Symbol.asyncDispose]: async () => {},
    archive: async () => { packed.push(allowed); return { file: new Blob(["zip"]), inputs: INPUTS, [Symbol.asyncDispose]: async () => {} } },
  }))
  const control = createCloudAgentsControl({ account: service, prepareImage, machines: options.machines ?? NO_MACHINES, buildRole: BUILD_ROLE, ...(options.now === undefined ? {} : { now: options.now }) })
  const account = createCloudAgentsAccount(service, control)
  running.push(account)
  return { aws, service, control, account, packed }
}

/** Runs one verb of the noun as the command line does, over the same request server, and gives what it printed. */
function noun(account: CloudAgentsAccount, projectRoot = PROJECT) {
  return async (verb: Parameters<typeof runCloudAgentsVerb>[0], ...args: readonly string[]) => {
    const lines: string[] = []
    process.exitCode = 0
    await runCloudAgentsVerb(verb, args, {
      directories: testDirectories(projectRoot),
      accountRequest: async (request, onAnswer) => { await account.serveRequest?.(request, async (answer) => { onAnswer(answer) }, new AbortController().signal) },
    }, (line) => { lines.push(line) })
    return { text: lines.join("\n"), exitCode: process.exitCode }
  }
}

/** Waits until the build of the only image runs, and answers the image. */
async function buildRuns(aws: ReturnType<typeof fakeAws>): Promise<string> {
  for (;;) {
    const [arn, image] = [...aws.images][0] ?? []
    if (arn !== undefined && image?.versions.at(-1)?.state === "IN_PROGRESS") return arn
    await Bun.sleep(0)
  }
}

/** Ends the build of the only image when it runs. */
async function endBuild(aws: ReturnType<typeof fakeAws>, end: "SUCCESSFUL" | "FAILED", log?: readonly string[]): Promise<void> {
  aws.endBuild(await buildRuns(aws), end, log)
}

async function setUp(control: CloudAgentsControl, choice: AccountChoice = CHOICE): Promise<void> {
  control.setUp(PROJECT, { ...choice, confirmedAccount: ACCOUNT })
  while (control.view(PROJECT).work !== null) await Bun.sleep(0)
}

const prepared: PrepareImage = async () => ({
  kind: "prepared", files: 12, bytes: 2_048, setupScript: true, environmentFiles: [".env"],
  inputs: async () => INPUTS, [Symbol.asyncDispose]: async () => {},
  archive: async () => ({ file: new Blob(["zip"]), inputs: INPUTS, [Symbol.asyncDispose]: async () => {} }),
})

describe("flywheel cloud-agents", () => {
  test("sets up, builds, and removes only with the account number that its plan showed", async () => {
    const { aws, account, service } = await computer()
    const run = noun(account)
    expect((await run("status")).text).toContain("Agents work on small machines in your own AWS account")

    const plan = await run("setup", "--profile", "work")
    expect(plan.text).toContain(`AWS account: ${ACCOUNT}`)
    expect(plan.text).toContain("This computer must stay on and connected while agents work.")
    expect(plan.text).toContain(`run the command again with --account ${ACCOUNT}.`)
    expect(aws.roles.size).toBe(0)

    const wrong = await run("setup", "--profile", "work", "--account", "999999999999")
    expect(wrong).toMatchObject({ exitCode: 1, text: expect.stringContaining(`now reaches AWS account ${ACCOUNT}, not the one that you confirmed. Flywheel changed nothing.`) })
    expect(aws.roles.size).toBe(0)

    expect(await run("setup", "--profile", "work", "--account", ACCOUNT)).toMatchObject({ exitCode: 0, text: expect.stringContaining(`AWS account ${ACCOUNT} is set up.`) })
    expect(service.project(PROJECT)).toMatchObject(CHOICE)

    expect((await run("status")).text).toContain("Machine image: not built yet\n  Until there is one, agents run on this computer.\n\nWhat goes to your AWS account\nProject files: 12 files, 2.0 KiB")

    const files = await run("build")
    expect(files.text).toContain("Project files: 12 files, 2.0 KiB")
    expect(files.text).toContain(".env: no\n  Stays on this computer")
    expect(await run("build", "--account", "999999999999")).toMatchObject({ exitCode: 1, text: expect.stringContaining(`This project uses AWS account ${ACCOUNT} now.`) })
    expect(aws.images.size).toBe(0)

    const failing = run("build", "--account", ACCOUNT)
    await endBuild(aws, "FAILED", ["step 1", "missing-tool: not found"])
    const failed = await failing
    expect(failed.text.match(/Packing/g)).toHaveLength(1)
    expect(failed).toMatchObject({ exitCode: 1, text: expect.stringContaining("missing-tool: not found") })
    expect((await run("log")).text).toContain("missing-tool: not found")
    const building = run("build", "--account", ACCOUNT)
    await endBuild(aws, "SUCCESSFUL")
    expect(await building).toMatchObject({ exitCode: 0, text: expect.stringContaining("The machine image is ready.") })

    const removal = await run("remove")
    expect(removal.text).toContain("Machine images: 1")
    expect(removal.text).toContain(`run the command again with --account ${ACCOUNT}.`)
    expect(aws.images.size).toBe(1)
    expect(await run("remove", "--account", ACCOUNT)).toMatchObject({ exitCode: 0, text: expect.stringContaining(`Flywheel removed everything that it made in AWS account ${ACCOUNT}.`) })
    expect([aws.images.size, aws.buckets.size, aws.anchors.length, aws.profiles.length]).toEqual([0, 0, 0, 0])
    expect(service.project(PROJECT)).toBeUndefined()
  })

  test.each([
    ["AWS withdraws a right", (aws: ReturnType<typeof fakeAws>) => { aws.denied.add("lambda:GetMicrovmImageVersion") }, "AWS did not permit lambda:GetMicrovmImageVersion."],
    ["AWS refuses the identity", (aws: ReturnType<typeof fakeAws>) => { aws.sessions.expired = true; aws.sessions.refusals = Number.POSITIVE_INFINITY }, "refuses this computer's identity"],
  ])("the build verb ends with the reason when %s, and a repaired setup goes on with the build", async (_case, refuse, reason) => {
    const { aws, account, control } = await computer()
    await setUp(control)
    const building = noun(account)("build", "--account", ACCOUNT)
    await buildRuns(aws)
    refuse(aws)
    const ended = await building
    expect(ended.exitCode).toBe(1)
    expect(ended.text).toContain(reason)
    expect(ended.text).not.toContain("is ready")
    expect(control.view(PROJECT).image?.state).toBe("building")
    aws.denied.clear()
    Object.assign(aws.sessions, { expired: false, refusals: 0 })
    await setUp(control)
    while (control.view(PROJECT).image?.failure !== undefined) await Bun.sleep(0)
    expect(control.view(PROJECT)).toMatchObject({ identityProblem: null, image: { state: "building" } })
    await endBuild(aws, "SUCCESSFUL")
    while (control.view(PROJECT).image?.state !== "ready") await Bun.sleep(0)
  })

  test("a refused retry shows its own reason without the earlier log, and only until a newer build or another image", async () => {
    const refusal = "This project has submodules."
    let refuses = false
    const { aws, account, control, service } = await computer({ prepareImage: async (...asked) => refuses ? { kind: "refused", reason: refusal } : await prepared(...asked) })
    await setUp(control)
    const failing = noun(account)("build", "--account", ACCOUNT)
    await endBuild(aws, "FAILED", ["missing-tool: not found"])
    await failing
    refuses = true
    const retried = await noun(account)("build", "--account", ACCOUNT)
    expect(retried.exitCode).toBe(1)
    expect(retried.text).toContain(refusal)
    expect(retried.text).not.toContain("missing-tool")
    // A background rebuild does not go through the control. It ends in a later millisecond than the refusal.
    await Bun.sleep(2)
    const rebuilt = service.build(PROJECT, { file: new Blob(["zip"]), inputs: INPUTS, [Symbol.asyncDispose]: async () => {} }, { account: ACCOUNT, region: REGION, environment_files: [] })
    await endBuild(aws, "SUCCESSFUL")
    await rebuilt
    expect(control.view(PROJECT).image).toEqual({ state: "ready", builtAt: expect.any(Number) })
    await noun(account)("build", "--account", ACCOUNT)
    expect(control.view(PROJECT).image).toMatchObject({ state: "failed", failure: { message: refusal } })
    await setUp(control, { ...CHOICE, region: "eu-west-1" })
    expect(control.view(PROJECT).image).toEqual({ state: "none" })
  })

  test("status reads the price before it answers", async () => {
    const { aws, control, service } = await computer()
    await setUp(control)
    control.build(PROJECT, ACCOUNT)
    await endBuild(aws, "SUCCESSFUL")
    while (control.view(PROJECT).image?.state !== "ready") await Bun.sleep(0)
    const restarted = createCloudAgentsControl({ account: service, prepareImage: prepared, machines: { ...NO_MACHINES, today: () => [{ region: REGION, ranMs: 7_200_000, running: 0 }] }, buildRole: BUILD_ROLE })
    expect(restarted.machines(PROJECT).today).toBeNull()
    expect((await noun(createCloudAgentsAccount(service, restarted))("status")).text).toContain("Today: ~$0.25")
  })

  test("a removal takes the region of the profile, also for a project that is not set up", async () => {
    const { aws, account, control } = await computer({ setting: async (name, profile) => name !== "region" ? undefined : profile === "work" ? REGION : "eu-west-1" })
    await setUp(control)
    const elsewhere = noun(account, "/work/elsewhere")
    expect(await elsewhere("remove")).toMatchObject({ exitCode: 1, text: "Cloud agents are not set up for this project." })
    expect((await elsewhere("remove", "--profile", "work")).text).toContain(`What goes from account ${ACCOUNT}`)
    expect(await control.removalPlan(PROJECT, { profile: "other" })).toMatchObject({ kind: "removal" })
    expect(aws.hosts.has("lambda.eu-west-1.amazonaws.com")).toBe(true)
    expect(await elsewhere("remove", "--profile", "work", "--account", ACCOUNT)).toMatchObject({ exitCode: 0, text: expect.stringContaining("Flywheel removed everything") })
    expect([aws.buckets.size, aws.anchors.length]).toEqual([0, 0])
  })

  test("prints the policy when a right is missing, and a usage error for an option that a verb does not take", async () => {
    const { aws, account } = await computer()
    aws.denied.add("iam:GetRole")
    const plan = await noun(account)("setup", "--profile", "work")
    expect(plan.exitCode).toBe(1)
    expect(plan.text).toContain('"Statement"')
    using errors = spyOn(console, "error").mockImplementation(() => {})
    expect(await noun(account)("status", "--account", ACCOUNT)).toEqual({ text: "", exitCode: 2 })
    expect(errors.mock.calls[0]?.[0]).toContain("The verb status takes no option --account.")
  })
})

describe("the control", () => {
  test("a failed sign-in gives the command it ran without looking up the profile again", async () => {
    const { run, calls } = fakeOwnedCommandRunner(async ([, verb, , setting, profile]) =>
      verb === "configure" && setting === "source_profile" && profile === "--profile=work" ? ownedCommandResult("source\n") : ownedCommandResult("", 1))
    const { control } = await computer({ cli: createAwsCli({ run, which: () => "aws", loginShellPath: () => undefined }) })
    control.signIn(PROJECT, "work")
    while (control.view(PROJECT).work !== null) await Bun.sleep(0)
    expect(control.view(PROJECT).ended?.problem).toMatchObject({ command: "aws sso login --profile source", signIn: "work" })
    expect(calls.at(-1)?.command).toEqual(["aws", "sso", "login", "--profile", "source"])
  })

  test("a profile that the AWS CLI does not know is no profile without a region", async () => {
    const { control } = await computer({ setting: async () => undefined })
    expect(await control.accountPlan({ profile: "nosuch" })).toMatchObject({ kind: "problem", problem: { message: 'The AWS CLI has no usable profile "nosuch".', command: "aws configure sso --profile nosuch" } })
    expect(await control.accountPlan({ profile: "work" })).toMatchObject({ kind: "problem", problem: { message: 'The profile "work" names no region.' } })
  })

  test("only the environment files that the person allowed go into a build", async () => {
    const { aws, control, packed } = await computer()
    await setUp(control)
    expect(await control.projectFiles(PROJECT)).toMatchObject({ environmentFiles: [".env"] })
    expect(control.view(PROJECT).project?.environmentFiles).toEqual([])
    await control.allowFile(PROJECT, ".env", true)
    expect(control.view(PROJECT).project?.environmentFiles).toEqual([".env"])
    expect(control.build(PROJECT, ACCOUNT)).toEqual({ ok: true })
    expect(control.build(PROJECT, ACCOUNT)).toMatchObject({ ok: false, error: "A build of this project's machine image runs already." })
    await endBuild(aws, "SUCCESSFUL")
    while (control.view(PROJECT).image?.state !== "ready") await Bun.sleep(0)
    expect(packed).toEqual([[".env"]])
  })

  test("the copies of the project's files on this computer are gone while AWS builds", async () => {
    const copies = new Set<string>()
    const copy = (name: string) => { copies.add(name); return { [Symbol.asyncDispose]: async () => { copies.delete(name) } } }
    const { aws, control } = await computer({ prepareImage: async (...asked) => {
      const read = await prepared(...asked)
      return read.kind === "refused" ? read : { ...read, ...copy("reading"), archive: async () => ({ ...await read.archive(), ...copy("archive") }) }
    } })
    await setUp(control)
    control.build(PROJECT, ACCOUNT)
    await buildRuns(aws)
    expect([...copies]).toEqual([])
  })

  test("a project that cannot have an image says why, and its build reaches no AWS", async () => {
    const { aws, control } = await computer({ prepareImage: async () => ({ kind: "refused", reason: "This project has no Git history." }) })
    await setUp(control)
    expect(await control.projectFiles(PROJECT)).toEqual({ kind: "problem", problem: { message: "This project has no Git history." } })
    control.build(PROJECT, ACCOUNT)
    while (control.view(PROJECT).image?.state === "packing") await Bun.sleep(0)
    expect(control.view(PROJECT).image).toMatchObject({ state: "failed", failure: { message: "This project has no Git history.", hasLog: false } })
    expect(aws.images.size).toBe(0)
  })

  test("a build sends nothing when the project's region changed while its files were packed, and says so", async () => {
    const packing = Promise.withResolvers<void>()
    const { aws, control } = await computer({ prepareImage: async (...asked) => { await packing.promise; return prepared(...asked) } })
    await setUp(control)
    control.build(PROJECT, ACCOUNT)
    await setUp(control, { ...CHOICE, region: "eu-west-1" })
    packing.resolve()
    while (control.builds(PROJECT)) await Bun.sleep(0)
    expect(control.view(PROJECT).image).toMatchObject({ state: "failed", failure: { message: expect.stringContaining("in eu-west-1 now") } })
    expect([aws.images.size, ...[...aws.buckets.values()].map(({ objects }) => objects.size)]).toEqual([0, 0, 0])
  })

  test("the total of today counts the machines of every region at its price, and is unknown before the price", async () => {
    const { control } = await computer({ machines: { ...NO_MACHINES, today: () => [{ region: REGION, ranMs: 7_200_000, running: 3 }] } })
    expect(control.machines(PROJECT).today).toBeNull()
    await control.readPrice(PROJECT)
    const { today } = control.machines(PROJECT)
    expect(today?.usd).toBeCloseTo(0.2522, 4)
    expect(today?.usdPerHour).toBeCloseTo(0.3783, 4)
  })
})

describe("the background refresh", () => {
  const HOUR = 60 * 60_000

  /** What a test changes of the project, and how often it was read and packed. A reading waits for `held`. */
  interface ChangingProject { inputs: typeof INPUTS; refusal?: string; held?: Promise<void>; reads: number; packs: number }

  /** A project with an image, whose files a test can change. Only the control's clock moves, so each build ends in the
   *  first hour. */
  async function builtProject() {
    const clock = { now: 0 }
    const project: ChangingProject = { inputs: INPUTS, reads: 0, packs: 0 }
    const now = () => Date.now() + clock.now
    const prepareImage: PrepareImage = async () => {
      project.reads += 1
      await project.held
      const { inputs, refusal } = project
      return refusal !== undefined ? { kind: "refused", reason: refusal } : {
        kind: "prepared", files: 1, bytes: 1, setupScript: true, environmentFiles: [], inputs: async () => inputs, [Symbol.asyncDispose]: async () => {},
        archive: async () => { project.packs += 1; return { file: new Blob(["zip"]), inputs, [Symbol.asyncDispose]: async () => {} } },
      }
    }
    const { aws, service, control } = await computer({ now, prepareImage })
    /** The control of a new process, which knows only what the store holds. */
    const reopened = () => {
      const next = createCloudAgentsControl({ account: service, prepareImage, machines: NO_MACHINES, buildRole: BUILD_ROLE, now })
      running.push(next)
      return next
    }
    await setUp(control)
    const settled = async () => { while (control.builds(PROJECT)) await Bun.sleep(0) }
    control.build(PROJECT, ACCOUNT)
    await endBuild(aws, "SUCCESSFUL")
    await settled()
    const versions = () => [...aws.images.values()].at(-1)?.numbers
    /** Asks as a launch does, and waits until nothing more comes of it. */
    const ask = async () => { control.refresh(PROJECT, ["age"]); for (let turns = 0; turns < 50; turns += 1) await Bun.sleep(0) }
    const failRefresh = async () => { control.refresh(PROJECT, ["age"]); await endBuild(aws, "FAILED", ["no network"]); await settled() }
    return { aws, service, control, reopened, clock, project, settled, versions, ask, failRefresh }
  }

  test("repeated asks are one build, and the serving image stays until the new one is ready", async () => {
    const { aws, service, control, project, settled, versions } = await builtProject()
    for (let asks = 0; asks < 5; asks += 1) control.refresh(PROJECT, ["commits"])
    await buildRuns(aws)
    control.refresh(PROJECT, ["age"])
    expect(control.view(PROJECT).image).toMatchObject({ state: "building", builtAt: expect.any(Number) })
    expect(service.image(PROJECT)?.active?.version).toBe("1.0")
    await endBuild(aws, "SUCCESSFUL")
    await settled()
    expect(service.image(PROJECT)).toMatchObject({ state: "ready", active: { version: "2.0" } })
    expect([versions(), project.packs]).toEqual([2, 2])
  })

  test("a failed one keeps the image, waits an hour, and then builds only for another setup or after a day", async () => {
    const { control, clock, project, versions, ask, failRefresh, aws, settled } = await builtProject()
    await failRefresh()
    expect(control.view(PROJECT).image).toMatchObject({ state: "failed", builtAt: expect.any(Number), failure: { hasLog: true } })
    const reads = project.reads
    for (let launches = 0; launches < 5; launches += 1) await ask()
    expect([versions(), project.reads]).toEqual([2, reads])
    clock.now = 2 * HOUR
    // Another commit changes nothing that the setup installs. One reading an hour finds that out.
    project.inputs = { ...INPUTS, commit: "d", head: "head-2" }
    for (let launches = 0; launches < 5; launches += 1) await ask()
    expect([versions(), project.reads]).toEqual([2, reads + 1])
    clock.now = 4 * HOUR
    project.inputs = { ...INPUTS, dependencyFiles: "other" }
    await failRefresh()
    expect(versions()).toBe(3)
    clock.now = 23 * HOUR
    await ask()
    expect(versions()).toBe(3)
    clock.now = 25 * HOUR
    control.refresh(PROJECT, ["age"])
    await endBuild(aws, "SUCCESSFUL")
    await settled()
    expect([versions(), control.view(PROJECT).image?.state]).toEqual([4, "ready"])
  })

  test("one that never reached AWS says why, throws nothing, and waits too", async () => {
    const { control, project, versions, ask, settled } = await builtProject()
    project.refusal = "This project has Git submodules (a)."
    control.refresh(PROJECT, ["age"])
    await settled()
    while (control.view(PROJECT).image?.state !== "failed") await Bun.sleep(0)
    expect(control.view(PROJECT).image).toMatchObject({ builtAt: expect.any(Number), failure: { message: project.refusal } })
    const reads = project.reads
    await ask()
    expect([versions(), project.reads]).toEqual([1, reads])
  })

  test("an image that is gone at AWS stops serving at once, and gets a new name", async () => {
    const { aws, service, control, settled, versions, failRefresh } = await builtProject()
    const before = service.image(PROJECT)?.arn
    // The wait after a failure is for an image that still serves.
    await failRefresh()
    aws.images.clear()
    control.refresh(PROJECT, ["missing"])
    while (service.image(PROJECT)?.active !== undefined) await Bun.sleep(0)
    await endBuild(aws, "SUCCESSFUL")
    await settled()
    expect(service.image(PROJECT)).toMatchObject({ state: "ready", active: { version: "1.0" } })
    expect(service.image(PROJECT)?.arn).not.toBe(before)
    expect(versions()).toBe(1)
  })

  test("a restart while the image that replaces a lost one is packed does not bring back an older failure", async () => {
    const { aws, service, control, reopened, project, failRefresh } = await builtProject()
    await failRefresh()
    aws.images.clear()
    const stopped = Promise.withResolvers<void>()
    project.held = stopped.promise
    control.refresh(PROJECT, ["missing"])
    while (!control.builds(PROJECT)) await Bun.sleep(0)
    const closed = control.dispose()
    stopped.reject(new Error("Flywheel is stopping."))
    await closed
    delete project.held
    const next = reopened()
    expect(next.view(PROJECT).image).toEqual({ state: "none" })
    next.refresh(PROJECT, ["age"])
    await endBuild(aws, "SUCCESSFUL")
    while (next.builds(PROJECT)) await Bun.sleep(0)
    expect(service.image(PROJECT)?.state).toBe("ready")
  })

  test("one that reads the project while the person sets up another region builds nothing there", async () => {
    const { control, clock, project, failRefresh } = await builtProject()
    await failRefresh()
    clock.now = 2 * HOUR
    project.inputs = { ...INPUTS, dependencyFiles: "other" }
    const read = Promise.withResolvers<void>()
    project.held = read.promise
    const { reads, packs } = project
    control.refresh(PROJECT, ["dependency-files"])
    while (project.reads === reads) await Bun.sleep(0)
    await setUp(control, { ...CHOICE, region: "eu-west-1" })
    read.resolve()
    for (let turns = 0; turns < 50; turns += 1) await Bun.sleep(0)
    expect(project.packs).toBe(packs)
    expect(control.view(PROJECT).image).toEqual({ state: "none" })
  })

  test("a project that nobody built, or that is not set up, starts nothing", async () => {
    const { aws, control } = await computer()
    control.refresh(PROJECT, ["missing"])
    await setUp(control)
    control.refresh(PROJECT, ["age"])
    for (let turns = 0; turns < 50; turns += 1) await Bun.sleep(0)
    expect(aws.images.size).toBe(0)
    expect(control.view(PROJECT).image).toEqual({ state: "none" })
  })
})

describe("the project's service", () => {
  /** The service over a scripted view. */
  function service(first: CloudAgentsView) {
    let view = first
    const reads = { state: 0, machines: 0 }
    const listeners = new Set<(change: "state" | "machines") => void>()
    const published: CloudAgentsView[] = []
    const notices: NotificationEpisodeInput[] = []
    const control = {
      view: () => { reads.state++; return view }, machines: () => { reads.machines++; return view.machines },
      readPrice: async () => {}, subscribe: (listener: (change: "state" | "machines") => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    }
    const made = createCloudAgentsService({
      accountModules: { service: (handle) => composeModuleServices([["cloud-agents", { control }]]).get(handle), fault: () => undefined, subscribe: () => () => {} },
      directories: testDirectories(PROJECT), enabled: () => true, onSelectionChanged: () => () => {},
      notify: async (notice) => { notices.push(notice) },
      publish: ({ payload }) => { if (payload.kind === "cloud_agents.changed") published.push(payload.cloudAgents) },
    })
    running.push(made)
    made.start?.()
    return { made, published, notices, reads, change(next: CloudAgentsView, kind: "state" | "machines" = "state") { view = next; for (const listener of listeners) listener(kind) } }
  }

  test("sends the machines only while a client watches, also when its connection ends without a word", async () => {
    const { made, published, change } = service(runningView)
    const routes = composeAccountModuleProtocolRuntimes([cloudAgentsModule], { modules: composeModuleServices([["cloud-agents", made]]), publish: () => undefined, snapshotPosition: () => 0 }, () => ["cloud-agents"])
    running.push(routes)
    expect(published.at(-1)?.machines).toBeNull()
    change(runningView, "machines")
    expect(published).toHaveLength(1)
    const [phone, desktop] = [new Rpc.ServerClient(1), new Rpc.ServerClient(2)]
    await routes.mutate({ type: "cloud_agents.watch", open: true }, phone)
    await routes.mutate({ type: "cloud_agents.watch", open: true }, desktop)
    expect(published.at(-1)?.machines?.rows).toHaveLength(2)
    await routes.mutate({ type: "cloud_agents.watch", open: false }, desktop)
    expect(published.at(-1)?.machines?.rows).toHaveLength(2)
    routes.disconnect(phone)
    expect(published.at(-1)?.machines).toBeNull()
    const sent = published.length
    change(runningView, "machines")
    expect(published).toHaveLength(sent)
    // A watch that overtakes the end of its own connection starts nothing.
    await routes.mutate({ type: "cloud_agents.watch", open: true }, phone)
    expect(published).toHaveLength(sent)
  })

  test("a change of a machine reads only the machines, and nothing reads them while nobody watches", async () => {
    const { made, published, reads, change } = service(runningView)
    change(runningView)
    expect(reads.machines).toBe(0)
    made.watch(true, new AbortController().signal)
    const before = { ...reads }
    const machines = runningView.machines
    if (machines === null) throw new Error("The view has machines")
    const later = { ...runningView, machines: { ...machines, rows: machines.rows.slice(1) } }
    for (let changes = 0; changes < 20; changes++) change(later, "machines")
    expect(reads).toEqual({ state: before.state, machines: before.machines + 20 })
    expect(published.at(-1)).toEqual(later)
  })

  test("a failed rebuild and a refused identity raise one notice each, which opens Cloud agents and ends with its cause", () => {
    const action = { kind: "open-surface", surface: "cloud-agents", name: "Cloud agents" }
    const { notices, change } = service(runningView)
    const raised = () => notices.flatMap((notice) => notice.type === "raise" ? [notice.occurrence] : [])
    const rebuild = { ...failedBuildView, image: { ...failedBuildView.image, state: "failed" as const, builtAt: 1 } }
    change(rebuild)
    change(rebuild)
    expect(raised()).toEqual([expect.objectContaining({ sourceId: "cloud-agents.rebuild", action, message: expect.stringContaining("Cloud agents go on with the earlier image.") })])
    change({ ...runningView, identityProblem: { message: "AWS refuses this computer's identity." } })
    expect(notices.at(-2)).toEqual({ type: "resolve", sourceId: "cloud-agents.rebuild" })
    expect(raised().at(-1)).toMatchObject({ sourceId: "cloud-agents.identity", severity: "alert", action, message: "AWS refuses this computer's identity." })
    change(runningView)
    expect(notices.at(-1)).toEqual({ type: "resolve", sourceId: "cloud-agents.identity" })
  })

  test("the first build that fails is no failed rebuild, because no agent runs on an earlier image", () => {
    const { notices } = service(failedBuildView)
    expect(notices.filter(({ type }) => type === "raise")).toEqual([])
  })
})
