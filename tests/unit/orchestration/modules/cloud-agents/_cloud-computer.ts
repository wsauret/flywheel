import { afterEach } from "bun:test"
import { BUILD_ROLE } from "../../../../../src/orchestration/modules/cloud-agents/account/account-objects.js"
import type { AwsCli } from "../../../../../src/orchestration/modules/cloud-agents/aws/aws-cli.js"
import { runCloudAgentsVerb } from "../../../../../src/orchestration/modules/cloud-agents/cli/verbs.js"
import { createCloudAgentsAccount, type CloudAgentsAccount } from "../../../../../src/orchestration/modules/cloud-agents/control/account-server.js"
import { type AccountChoice, createCloudMachinesAccountService } from "../../../../../src/orchestration/modules/cloud-agents/control/account-service.js"
import { type CloudAgentsControl, createCloudAgentsControl } from "../../../../../src/orchestration/modules/cloud-agents/control/cloud-agents-control.js"
import type { LiveMachines, PrepareImage } from "../../../../../src/orchestration/modules/cloud-agents/control/ports.js"
import type { WriteScript } from "../../../../../src/orchestration/modules/cloud-agents/control/setup-jobs.js"
import { createAccessStore } from "../../../../../src/orchestration/modules/cloud-agents/control/access-store.js"
import { createSetupStore } from "../../../../../src/orchestration/modules/cloud-agents/control/setup-store.js"
import { createRuntimeConfigOwner } from "../../../../../src/orchestration/config/runtime-config-owner.js"
import { temporaryDirectories, testDirectories } from "../../../../helpers/directories.js"
import { ACCOUNT, fakeAws, REGION, signIn } from "./_fake-aws.js"

export const PROJECT = "/work/app"
export const CHOICE = { profile: "work", region: REGION }
export const NO_MACHINES: LiveMachines = { of: () => [], today: () => [], subscribe: () => () => {} }
export const INPUTS = { setupScript: "a", dependencyFiles: "b", recipe: "1", commit: "c", head: "head-1" }

/** Waits until the build of the only image runs, and answers the image. */
export async function buildRuns(aws: ReturnType<typeof fakeAws>): Promise<string> {
  for (;;) {
    const [arn, image] = [...aws.images][0] ?? []
    if (arn !== undefined && image?.versions.at(-1)?.state === "IN_PROGRESS") return arn
    await Bun.sleep(0)
  }
}

/** Ends the build of the only image when it runs. */
export async function endBuild(aws: ReturnType<typeof fakeAws>, end: "SUCCESSFUL" | "FAILED", log?: readonly string[]): Promise<void> {
  aws.endBuild(await buildRuns(aws), end, log)
}

export async function setUp(control: CloudAgentsControl, choice: AccountChoice = CHOICE): Promise<void> {
  control.setUp(PROJECT, { ...choice, confirmedAccount: ACCOUNT })
  while (control.view(PROJECT).work !== null) await Bun.sleep(0)
}

export const prepared: PrepareImage = async () => ({
  kind: "prepared", files: 12, bytes: 2_048, setupScript: true, environmentFiles: [".env"],
  inputs: async () => INPUTS, [Symbol.asyncDispose]: async () => {},
  archive: async () => ({ file: new Blob(["zip"]), inputs: INPUTS, [Symbol.asyncDispose]: async () => {} }),
})

/** Runs one verb of the noun as the command line does, over the same request server, and gives what it printed. */
export function noun(account: CloudAgentsAccount, projectRoot = PROJECT) {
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

interface ComputerOptions {
  readonly managedMachine?: () => Promise<string>
  /** The two names of each project. By default both are its folder. */
  readonly nameOf?: (projectRoot: string) => string
  readonly rootOf?: (addressName: string) => string | undefined
  readonly machines?: LiveMachines
  readonly prepareImage?: PrepareImage
  readonly writeScript?: WriteScript
  readonly setting?: AwsCli["setting"]
  readonly cli?: AwsCli
  readonly now?: () => number
}

/** Makes the account service of computers before a fake AWS, and ends them after each test of the calling file. */
export function cloudComputers() {
  const temporary = temporaryDirectories()
  const running: { dispose(): Promise<void> | void }[] = []
  afterEach(async () => { for (const each of running.splice(0).toReversed()) await each.dispose() })

  /** One computer with a project that has a setup script and one environment file. */
  async function computer(options: ComputerOptions = {}) {
    const aws = fakeAws()
    const root = temporary("cloud-agents-")
    const config = await createRuntimeConfigOwner({ userDataRoot: root, watch: false })
    running.push(config)
    const cli: AwsCli = options.cli ?? {
      run: async () => { throw new Error("the AWS CLI does not run") },
      profiles: async () => ["other", "work"],
      setting: options.setting ?? (async (name) => name === "region" ? REGION : undefined),
      signInOf: async (profile) => ({ profile, command: ["aws", "sso", "login", "--profile", profile] }),
      signIn: async () => undefined,
    }
    const userDataRoot = temporary("cloud-agents-data-")
    const packed: (readonly string[])[] = []
    const prepareImage: PrepareImage = async (projectRoot, allowed, signal) => {
      const read = await (options.prepareImage ?? prepared)(projectRoot, allowed, signal)
      return read.kind === "refused" ? read : { ...read, [Symbol.asyncDispose]: () => read[Symbol.asyncDispose](), archive: async () => { packed.push(allowed); return await read.archive() } }
    }
    /** What a control needs beside the account service. */
    const ports = {
      prepareImage, rootOf: options.rootOf ?? ((name: string) => name), machines: options.machines ?? NO_MACHINES, buildRole: BUILD_ROLE, setups: createSetupStore(userDataRoot, "installed"),
      access: createAccessStore(userDataRoot, "installed"),
      writeScript: options.writeScript ?? (async (_root: string, request: Parameters<WriteScript>[1]) => request.failedBuild ? { kind: "blocked" as const, reason: "Correct the script." } : { kind: "kept" as const }), ...(options.now === undefined ? {} : { now: options.now }),
    }
    /** Starts the account service of one process of Flywheel over what the earlier ones stored. */
    function start() {
      const service = createCloudMachinesAccountService({
        userDataRoot, lane: "installed", config, cli, launcher: { spawnOwned: () => { throw new Error("no program starts") } },
        ...(options.managedMachine ? { managedMachine: options.managedMachine } : { signIn: () => signIn() }), fetch: aws.fetch, openBucket: aws.openBucket, sleep: async (_ms, signal) => { await Bun.sleep(0); signal.throwIfAborted() },
      })
      const control = createCloudAgentsControl({ ...ports, account: service })
      const account = createCloudAgentsAccount(service, control, options.nameOf ?? ((projectRoot) => projectRoot))
      running.push(account)
      return { service, control, account }
    }
    return { aws, root, userDataRoot, config, packed, ports, start, ...start() }
  }
  return { computer, running }
}
