import { basename } from "node:path"
import { Log } from "../../../../infra/diagnostics/log.js"
import type { CloudAgentsAccountPlan, CloudAgentsDone, CloudAgentsImage, CloudAgentsMachines, CloudAgentsPlacement, CloudAgentsProblem, CloudAgentsProfiles, CloudAgentsProjectFiles, CloudAgentsRemovalPlan, CloudAgentsView } from "../../../../protocol/modules/cloud-agents.js"
import type { AccountChoice, CloudMachinesAccountService } from "./account-service.js"
import type { AccountObject } from "../account/foreign-object.js"
import { AwsError } from "../aws/aws-error.js"
import { sameDestination, type CloudAgentsProject } from "../config.js"
import type { ImageArchive } from "../image/image-build.js"
import { mayRetry, type ImageInputs, type RefreshReason } from "../image/refresh-rule.js"
import type { LiveMachines, PrepareImage } from "./ports.js"
import { accountChanged, problemOf, setupProblem, unsupportedRegion } from "./problems.js"
import { type ConfirmedSetup, createSetupJobs, type WriteScript } from "./setup-jobs.js"
import type { AccessStore } from "./access-store.js"
import type { SetupStore } from "./setup-store.js"

const log = Log.create({ service: "cloud-agents" })

/** Where the price comes from before a project has a region. It is nearly the same in all of them. */
const COMMON_REGION = "us-east-1"

interface Stopped { readonly problem: CloudAgentsProblem }
type Problematic<T> = T | (Stopped & { readonly kind: "problem" })
type Work = NonNullable<CloudAgentsView["work"]>
type Ended = NonNullable<CloudAgentsView["ended"]>

/** The view of a project without its machines, which change on their own and far more often. */
export type CloudAgentsState = Omit<CloudAgentsView, "machines">

/** Everything that a person can see and do about the cloud agents of each project (PI-CLOUD-021). It lives with the
 *  account, so its work goes on when a client leaves or a project closes, and the command line and every client share it.
 *  It knows a project by its `address.name`, which a rename of the folder keeps.
 *  A call that starts work answers at once, and the view then tells how it goes. */
export interface CloudAgentsControl {
  /** An interactive client opened this project. Start eligible setup in the background, without waiting for AWS. */
  openProject(addressName: string): void
  /** Change the default only in the account and region that the person confirmed. */
  setAutomatic(addressName: string, choice: Parameters<CloudMachinesAccountService["setAutomatic"]>[1]): Promise<CloudAgentsDone>
  /** Reassess only the guidance of a project that already uses cloud machines. */
  checkGuidance(addressName: string): void
  /** Reads what this computer knows. Passive views skip the first disk read until the panel opens. */
  view(addressName: string, loadAccess?: boolean): CloudAgentsState
  /** The machines of the project from memory, cheap enough for each change of one. */
  machines(addressName: string): CloudAgentsMachines
  /** Hears each change of any view until the returned function runs. `machines` tells that only the machines changed. */
  subscribe(listener: (change: "state" | "machines") => void): () => void
  /** Brings the prices that the view and the machines need, for someone who starts to look. Settles when they are there
   *  or could not be read. */
  readPrice(addressName: string): Promise<void>
  profiles(addressName: string): Promise<CloudAgentsProfiles>
  accountPlan(choice: { readonly profile: string; readonly region?: string | undefined }): Promise<CloudAgentsAccountPlan>
  projectFiles(addressName: string): Promise<CloudAgentsProjectFiles>
  /** `typed` goes before what the project is set up with, and the profile names a region that neither gives. */
  removalPlan(addressName: string, typed?: Partial<AccountChoice>): Promise<CloudAgentsRemovalPlan>
  buildLog(addressName: string): string | null
  signIn(addressName: string, profile: string): CloudAgentsDone
  setUp(addressName: string, choice: AccountChoice & { readonly confirmedAccount: string }): CloudAgentsDone
  build(addressName: string, confirmedAccount: string): CloudAgentsDone
  /** Starts the unattended setup of the project, or joins the one that runs (PI-CLOUD-024). With `profile` it first sets up
   *  the AWS account. Without it, it goes on in the account that the project uses, and refuses a confirmation that no longer
   *  fits the project. Nothing goes to another account or region, and no untracked environment file that is not confirmed. */
  startSetup(addressName: string, confirmed: { readonly ensureImage?: true; readonly confirmedAccount: string; readonly region: string; readonly environmentFiles: readonly string[]; readonly profile?: string | undefined; readonly automatic?: true | undefined }): CloudAgentsDone
  /** Asks for a new image in the background, because the one that serves is outdated or gone (PI-CLOUD-003). It answers at
   *  once and never throws. It builds once for all asks that come while a build runs, with the environment files that the
   *  person allowed, and only for a project whose image the person built before. After a failure it waits (`mayRetry`),
   *  except for an image that AWS lost since.
   *  Only the image in the view tells how it goes. */
  refresh(addressName: string, reasons: readonly RefreshReason[]): void
  /** Whether a build that `build` started still runs under this control. The view then tells how it ended. The image can
   *  stay "building" after that, when AWS builds it and Flywheel cannot follow it. */
  builds(addressName: string): boolean
  /** Account work can outlive every project executor and SSH client. */
  idle(): boolean
  remove(addressName: string, confirmed: { readonly confirmedAccount: string; readonly everyone?: true | undefined }, typed?: Partial<AccountChoice>): CloudAgentsDone
  place(addressName: string, agents: CloudAgentsPlacement | "default"): Promise<CloudAgentsDone>
  allowFile(addressName: string, path: string, allowed: boolean): Promise<CloudAgentsDone>
  /** Settles when no build of this control has files in the temporary folder any more. The account service ends the
   *  builds that wait for AWS. */
  dispose(): Promise<void>
}

const PURPOSES = {
  bucket: "Private storage for uploads, emptied after a day",
  role: "Rights to run machines",
  "trust-anchor": "Trust in this computer's own certificate",
  profile: "Limits of that trust",
  "service-linked-role": "Role that AWS adds for such identities",
} satisfies { [Kind in AccountObject["kind"]]: string }
const OBJECT_KINDS = {
  bucket: "S3 bucket", role: "IAM role", "trust-anchor": "IAM Roles Anywhere trust anchor", profile: "IAM Roles Anywhere profile", "service-linked-role": "IAM role",
} satisfies { [Kind in AccountObject["kind"]]: string }
const OBJECT_STATES = { absent: "new", incomplete: "repaired", ready: "kept" } as const

const NOT_SET_UP: CloudAgentsProblem = { message: "Cloud agents are not set up for this project." }
const refused = (error: string): CloudAgentsDone => ({ ok: false, error })
const DONE: CloudAgentsDone = { ok: true }
const SETUP_RUNS = "The setup of this project runs already. Wait until it ends."
const BUILD_RUNS = "A build of this project's machine image runs already."
const otherAccount = (account: string): string => `This project uses AWS account ${account} now. Look at it again, then build.`

/** The build runs at AWS, and Flywheel cannot see how. A setup repairs the identity and its rights, and follows it again. */
const notFollowed = ({ message }: CloudAgentsProblem): CloudAgentsProblem =>
  ({ message: `Flywheel cannot follow the build at AWS any more. ${message}`, advice: "Set up the account again. Flywheel then follows the build to its end." })

/** The answer of `read`, or the problem that stopped it. */
async function orProblem<T>(read: () => Promise<Problematic<T>>): Promise<Problematic<T>> {
  try { return await read() } catch (error) { return { kind: "problem", problem: problemOf(error) } }
}

export function createCloudAgentsControl({ account, rootOf, machines, buildRole, setups, access, now = Date.now, ...ports }: {
  readonly account: CloudMachinesAccountService
  /** Where the folder of a project is now, or undefined while it is gone. */
  readonly rootOf: (addressName: string) => string | undefined
  readonly prepareImage: PrepareImage
  readonly machines: LiveMachines
  /** The name of the role that only image builds use. */
  readonly buildRole: string
  readonly setups: SetupStore
  readonly access: AccessStore
  /** Lets a model write or correct the setup script in the project. */
  readonly writeScript: WriteScript
  readonly now?: () => number
}): CloudAgentsControl {
  const folderOf = (addressName: string): string => {
    const root = rootOf(addressName)
    if (root === undefined) throw new Error("The folder of this project is gone.")
    return root
  }
  const prepareImage: PrepareImage = async (addressName, ...reading) => await ports.prepareImage(folderOf(addressName), ...reading)
  const writeScript: WriteScript = async (addressName, ...task) => await ports.writeScript(folderOf(addressName), ...task)
  const listeners = new Set<(change: "state" | "machines") => void>()
  const changed = (change: "state" | "machines" = "state"): void => { for (const listener of listeners) listener(change) }
  const stop = new AbortController()
  const removing = new Set<string>()
  const working = new Map<string, Work>()
  /** How work ended. `jobs` tells it for a setup that could not set up the AWS account, also after a restart. */
  const ended = new Map<string, Ended>()
  /** The start of the build that runs for each project. */
  const building = new Map<string, number>()
  /** Why a build of each project ended without a result that the account service records, and in which account and region. */
  const buildProblems = new Map<string, { readonly place: string; readonly at: number; readonly problem: CloudAgentsProblem }>()
  /** The refreshes that decide now whether they build, and when each project was last read for that. */
  const refreshing = new Set<string>()
  const refreshReads = new Map<string, number>()
  /** The builds and refreshes that run. */
  const runs = new Set<Promise<void>>()
  const prices = new Map<string, number>()
  const priceReads = new Map<string, Promise<void>>()
  const stopAccount = account.subscribe(() => changed())
  const stopMachines = machines.subscribe(() => changed("machines"))

  /** The account and region of the project's image. */
  function placeOf(addressName: string): string | undefined {
    const project = account.project(addressName)
    return project && `${project.account}/${project.region}`
  }

  /** The problem of the last build, until anything newer in the same account and region makes it history. */
  function unrecordedProblem(addressName: string) {
    const { active, failure, build } = account.image(addressName) ?? {}
    const stopped = buildProblems.get(addressName)
    const newest = Math.max(active?.builtAt ?? 0, failure?.at ?? 0, build?.startedAt ?? 0)
    return stopped !== undefined && stopped.place === placeOf(addressName) && stopped.at >= newest ? stopped : undefined
  }

  function image(addressName: string): CloudAgentsImage | null {
    const status = account.image(addressName)
    if (status === undefined) return null
    const { active, failure, build } = status
    const served = active === undefined ? {} : { builtAt: active.builtAt }
    const stopped = unrecordedProblem(addressName)
    const problem = stopped && { at: stopped.at, ...stopped.problem, hasLog: false }
    if (build !== undefined) return { state: build.phase, startedAt: build.startedAt, ...served, ...(build.followed || problem === undefined ? {} : { failure: problem }) }
    const packedSince = building.get(addressName)
    // The build stays in `building` for a moment after the account service recorded its end.
    if (packedSince !== undefined && Math.max(active?.builtAt ?? 0, failure?.at ?? 0) < packedSince) return { state: "packing", startedAt: packedSince, ...served }
    const failed = problem ?? (failure && { at: failure.at, message: failure.reason, hasLog: failure.log !== undefined })
    return { state: failed !== undefined ? "failed" : active === undefined ? "none" : "ready", ...served, ...(failed === undefined ? {} : { failure: failed }) }
  }

  async function readRegionPrice(region: string): Promise<void> {
    try {
      const usd = await account.price(region)
      if (usd === undefined) return
      prices.set(region, usd)
      changed()
    } catch (error) {
      log.debug("price of cloud machines was not read", { region, error: problemOf(error).message })
    } finally {
      priceReads.delete(region)
    }
  }

  async function readPrice(addressName: string): Promise<void> {
    const regions = new Set([account.project(addressName)?.region ?? COMMON_REGION, ...machines.today().map(({ region }) => region)])
    await Promise.all([...regions].filter((region) => !prices.has(region)).map((region) => {
      const read = priceReads.get(region) ?? readRegionPrice(region)
      priceReads.set(region, read)
      return read
    }))
  }

  /** Runs work in the AWS account that outlives the client that asked for it. */
  function start(addressName: string, kind: Work["kind"], run: () => Promise<Pick<Ended, "problem" | "remaining">>): CloudAgentsDone {
    if (workOf(addressName) !== undefined) return refused("Other work in the AWS account runs for this project. Wait until it ends.")
    working.set(addressName, { kind, startedAt: now() })
    ended.delete(addressName)
    changed()
    void run().catch((error: unknown) => ({ problem: problemOf(error) })).then((end) => {
      working.delete(addressName)
      if (stop.signal.aborted) return
      ended.set(addressName, { kind, at: now(), ...end })
      changed()
    })
    return DONE
  }

  /** The work in the AWS account that runs for the project, by itself or as the first part of a setup. */
  function workOf(addressName: string): Work | undefined {
    const first = jobs.accountWork(addressName)
    return working.get(addressName) ?? (first !== undefined && first.failure === undefined ? { kind: "setup", startedAt: first.startedAt } : undefined)
  }

  /** How the last work in the AWS account ended. */
  function endedOf(addressName: string): Ended | undefined {
    const failure = jobs.accountWork(addressName)?.failure
    return ended.get(addressName) ?? (failure && { kind: "setup", ...failure })
  }

  /** Packs the project for one build. The copy of the files that the reading made is deleted when it answers. */
  async function pack(addressName: string, { environment_files }: CloudAgentsProject): Promise<ImageArchive> {
    const prepared = await prepareImage(addressName, environment_files, stop.signal)
    if (prepared.kind === "refused") throw new Error(prepared.reason)
    await using files = prepared
    return await files.archive()
  }

  async function setUpAccount(addressName: string, choice: Omit<Parameters<CloudMachinesAccountService["setUp"]>[0], "addressName">): Promise<Pick<Ended, "problem">> {
    const result = await account.setUp({ ...choice, addressName })
    switch (result.kind) {
      case "ready": void readPrice(addressName); return {}
      case "account-changed": return { problem: accountChanged(choice.profile, result.account) }
      default: return { problem: setupProblem(result) }
    }
  }

  /** Runs one build of what `packed` answers. `signal` ends the wait for it, and the caller then tells why. */
  async function runBuild(addressName: string, confirmed: Parameters<CloudMachinesAccountService["build"]>[2], packed: () => Promise<ImageArchive>, { signal = stop.signal, attempt }: { readonly signal?: AbortSignal; readonly attempt?: string } = {}): Promise<void> {
    const before = account.image(addressName)
    const place = `${confirmed.account}/${confirmed.region}`
    try {
      await using archive = await packed()
      signal.throwIfAborted()
      await account.build(addressName, archive, confirmed, { attempt, signal })
    } catch (error) {
      if (signal.aborted) return
      const problem = problemOf(error)
      log.warn("machine image build did not finish", { error: problem.message })
      const status = account.image(addressName)
      if (status === undefined) return
      // The account service recorded why this build failed. An earlier failure is still there when this one never started.
      if (status.failure !== undefined && place === placeOf(addressName) && status.failure.at !== before?.failure?.at) return
      // The view states a refused identity itself.
      if (status.build !== undefined && account.identityRefusal(addressName) !== undefined) return
      buildProblems.set(addressName, { place: placeOf(addressName) ?? place, at: now(), problem: status.build === undefined ? problem : notFollowed(problem) })
    } finally {
      building.delete(addressName)
      changed()
    }
  }

  // Only setup changes the assessment. Machine updates and other projects' state changes need no store read.
  const assessments = new Map<string, { destination: Pick<CloudAgentsProject, "account" | "region">; assessment: CloudAgentsView["access"] }>()

  function assessmentOf(addressName: string, destination: Pick<CloudAgentsProject, "account" | "region">, load: boolean) {
    const known = assessments.get(addressName)
    if (known && sameDestination(destination, known.destination)) return known.assessment
    if (!load) return undefined
    let assessment: CloudAgentsView["access"]
    try { assessment = access.read(addressName, destination) } catch {
      log.warn("cloud agents project access could not be read")
    }
    assessments.set(addressName, { destination, assessment })
    return assessment
  }

  const jobs = createSetupJobs({
    store: setups, account, prepareImage, image, writeScript, now, signal: stop.signal, changed: () => changed(),
    access: {
      read: (root, destination) => access.read(root, destination),
      async assess(root, destination, assessment) {
        await access.assess(root, destination, assessment)
        assessments.set(root, { destination, assessment })
        log.info("cloud agents project access assessed", { proposals: assessment.proposals.length, gaps: assessment.gaps.length })
      },
    },
    async setUpAccount(addressName, choice) {
      const { problem } = await setUpAccount(addressName, choice)
      if (problem === undefined) {
        ended.set(addressName, { kind: "setup", at: now() })
        if (choice.automatic) await jobs.withdrawInactive()
      }
      return problem
    },
    async build(addressName, { confirmed, pack: packed, attempt, signal }) {
      beginBuild(addressName)
      // A removal ends the setup before its build has deleted its files, for which the end of the control waits.
      await track(runBuild(addressName, confirmed, packed, { attempt, signal }))
    },
  })

  /** Whether work or a build runs that a new build would meet. */
  const isBusy = (addressName: string): boolean => working.has(addressName) || building.has(addressName) || account.image(addressName)?.state === "building"

  function checkGuidance(addressName: string): void {
    const project = account.project(addressName)
    if (project?.agents !== "cloud-machines" || stop.signal.aborted || removing.has(project.account) || refreshing.has(addressName) || jobs.running(addressName) || isBusy(addressName)) return
    if (account.image(addressName)?.active !== undefined) jobs.check(addressName, project)
  }

  function openProject(addressName: string): void {
    checkGuidance(addressName)
    const destination = account.automatic()
    if (!destination || stop.signal.aborted || removing.has(destination.account) || jobs.running(addressName) || isBusy(addressName)) return
    const last = endedOf(addressName)
    if (last?.kind === "setup" && last.problem !== undefined) return
    const status = image(addressName)
    if (status !== null && status.state !== "none") return
    jobs.openProject(addressName, destination)
  }

  function track(run: Promise<void>): Promise<void> {
    runs.add(run)
    return run.finally(() => { runs.delete(run) })
  }

  function beginBuild(addressName: string): void {
    building.set(addressName, now())
    buildProblems.delete(addressName)
    changed()
  }

  /** What an image of the project would be made from now, or undefined for a project that cannot have one. */
  async function readInputs(addressName: string, project: CloudAgentsProject): Promise<ImageInputs | undefined> {
    refreshReads.set(addressName, now())
    const prepared = await prepareImage(addressName, project.environment_files, stop.signal)
    if (prepared.kind === "refused") return undefined
    await using files = prepared
    return await files.inputs()
  }

  async function refreshImage(addressName: string, reasons: readonly RefreshReason[]): Promise<void> {
    const project = account.project(addressName)
    const place = placeOf(addressName)
    const previous = account.image(addressName)
    if (project === undefined || previous?.arn === undefined || isBusy(addressName)) return
    const checking = jobs.checking(addressName)
    if (checking) {
      await checking
      if (stop.signal.aborted || removing.has(project.account) || placeOf(addressName) !== place || isBusy(addressName)) return
      if (account.project(addressName)?.agents !== "cloud-machines" || account.image(addressName)?.active?.version !== previous.active?.version) return
    }
    if (jobs.running(addressName)) return
    // An earlier failure says nothing about an image that AWS lost, and the account service forgets its own.
    if (reasons.includes("missing") && await account.checkImage(addressName)) buildProblems.delete(addressName)
    const failure = unrecordedProblem(addressName) ?? account.image(addressName)?.failure
    if (failure !== undefined && !await mayRetry(failure, { now: now(), lastRead: refreshReads.get(addressName), readInputs: () => readInputs(addressName, project) })) {
      log.debug("machine image refresh waits after a failure", { reasons })
      return
    }
    // The person can have started a build meanwhile, allowed other files, or chosen another account or region, where nobody
    // built an image yet.
    const current = account.project(addressName)
    if (stop.signal.aborted || current === undefined || placeOf(addressName) !== place || jobs.running(addressName) || isBusy(addressName)) return
    if (project.inherited && (!current.inherited || current.agents !== "cloud-machines")) return
    log.info("machine image refresh started", { reasons })
    beginBuild(addressName)
    void track(runBuild(addressName, current, () => pack(addressName, current)))
  }

  /** The region that the AWS CLI has for a profile. */
  async function regionOf(profile: string): Promise<Pick<AccountChoice, "region"> | Stopped> {
    const region = await account.cli.setting("region", profile)
    if (region !== undefined) return { region }
    if (!(await account.cli.profiles()).includes(profile)) throw new AwsError({ kind: "profile-unknown", profile })
    return { problem: { message: `The profile "${profile}" names no region.`, advice: "Choose the region for the machines." } }
  }

  async function removalChoice(addressName: string, typed: Partial<AccountChoice> = {}): Promise<AccountChoice | Stopped> {
    const project = account.project(addressName)
    const profile = typed.profile ?? project?.profile
    if (profile === undefined) return { problem: NOT_SET_UP }
    const region = typed.region ?? (profile === project?.profile ? project.region : undefined)
    const found = region === undefined ? await regionOf(profile) : { region }
    return "problem" in found ? found : { profile, region: found.region }
  }

  return {
    openProject, checkGuidance,
    async setAutomatic(addressName, choice) {
      try { await account.setAutomatic(addressName, choice) } catch (error) { return refused(problemOf(error).message) }
      await jobs.withdrawInactive()
      if (choice.enabled) openProject(addressName)
      return DONE
    },
    view(addressName, loadAccess = true) {
      const project = account.project(addressName)
      const automatic = account.automatic()
      const refusal = account.identityRefusal(addressName)
      const setup = jobs.view(addressName)
      const assessment = project && assessmentOf(addressName, project, loadAccess)
      return {
        ...(assessment === undefined ? {} : { access: assessment }),
        ...(automatic === undefined ? {} : { automatic }),
        project: project === undefined ? null : { profile: project.profile, region: project.region, account: project.account, agents: project.agents, environmentFiles: project.environment_files, ...(project.inherited ? { inherited: true } : {}) },
        usdPerMachineHour: prices.get(project?.region ?? COMMON_REGION) ?? null,
        image: image(addressName),
        ...(setup === undefined ? {} : { setup }),
        work: workOf(addressName) ?? null,
        ended: endedOf(addressName) ?? null,
        identityProblem: refusal === undefined ? null : { message: refusal },
      }
    },
    machines(addressName) {
      const today = { usd: 0, usdPerHour: 0, at: now() }
      let known = true
      for (const { region, ranMs, running } of machines.today()) {
        const price = prices.get(region)
        if (price === undefined) known = false
        else {
          today.usd += ranMs / 3_600_000 * price
          today.usdPerHour += running * price
        }
      }
      return { rows: machines.of(addressName), today: known ? today : null }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    readPrice,
    profiles: (addressName) => orProblem<CloudAgentsProfiles>(async () => {
      const [profiles, regions] = await Promise.all([account.cli.profiles(), account.regions()])
      const [first] = profiles
      if (first === undefined) return { kind: "problem", problem: { message: "The AWS CLI has no profile yet.", advice: "Make one with the command, then check again.", command: "aws configure sso" } }
      const used = [account.project(addressName), ...account.projects().values()].find((project) => project !== undefined && profiles.includes(project.profile))
      return { kind: "profiles", profiles, regions, chosen: used?.profile ?? (profiles.includes("default") ? "default" : first) }
    }),
    accountPlan: ({ profile, region: chosen }) => orProblem<CloudAgentsAccountPlan>(async () => {
      const found = chosen === undefined ? await regionOf(profile) : { region: chosen }
      if ("problem" in found) return { kind: "problem", problem: found.problem }
      const { region } = found
      try {
        const plan = await account.plan({ profile, region })
        switch (plan.kind) {
          case "region-unsupported": return { kind: "problem", region, problem: unsupportedRegion(region) }
          case "rights-missing": case "refused": return { kind: "problem", region, problem: setupProblem(plan) }
          case "plan": return {
            kind: "plan", region, account: plan.account, usdPerMachineHour: plan.usdPerMachineHour,
            objects: plan.objects.map(({ kind, name, state }) => ({ purpose: name === buildRole ? "Rights to build the images" : PURPOSES[kind], name: `${OBJECT_KINDS[kind]} ${name}`, state: OBJECT_STATES[state] })),
          }
        }
      } catch (error) {
        return { kind: "problem", region, problem: problemOf(error) }
      }
    }),
    projectFiles: (addressName) => orProblem<CloudAgentsProjectFiles>(async () => {
      const prepared = await prepareImage(addressName, account.project(addressName)?.environment_files ?? [], stop.signal)
      if (prepared.kind === "refused") return { kind: "problem", problem: { message: prepared.reason } }
      await using read = prepared
      const { files, bytes, setupScript, environmentFiles } = read
      return { kind: "files", files, bytes, setupScript, environmentFiles }
    }),
    removalPlan: (addressName, typed) => orProblem<CloudAgentsRemovalPlan>(async () => {
      const choice = await removalChoice(addressName, typed)
      if ("problem" in choice) return { kind: "problem", problem: choice.problem }
      const { account: number, own, everyone, others } = await account.planRemoval(choice)
      const projects = [...account.projects()].flatMap(([name, project]) => project.account === number ? [basename(rootOf(name) ?? name)] : [])
      return { kind: "removal", account: number, own, everyone, others, projects }
    }),
    buildLog: (addressName) => account.image(addressName)?.failure?.log ?? null,
    signIn: (addressName, profile) => start(addressName, "sign-in", async () => {
      const failure = await account.cli.signIn(profile, stop.signal)
      return failure === undefined ? {} : { problem: { ...failure, signIn: profile } }
    }),
    setUp(addressName, choice) {
      if (jobs.running(addressName) && !jobs.checking(addressName)) return refused(SETUP_RUNS)
      const started = start(addressName, "setup", () => setUpAccount(addressName, choice))
      if (started.ok) jobs.interruptCheck(addressName)
      // This attempt replaces a setup that stopped at the account.
      if (started.ok && jobs.accountWork(addressName) !== undefined) jobs.forgetFailure(addressName)
      return started
    },
    startSetup(addressName, { confirmedAccount, region, environmentFiles, profile, automatic, ensureImage }) {
      if (jobs.running(addressName) && !jobs.checking(addressName)) return DONE
      if (working.has(addressName)) return refused("Work in the AWS account runs for this project. Wait until it ends.")
      const confirmed: ConfirmedSetup = { account: confirmedAccount, region, environmentFiles }
      if (profile === undefined) {
        const project = account.project(addressName)
        if (project === undefined) return refused(NOT_SET_UP.message)
        if (project.account !== confirmedAccount) return refused(otherAccount(project.account))
        if (project.region !== region) return refused(`This project uses the region ${project.region} now. Look at it again, then build.`)
        const withdrawn = environmentFiles.filter((path) => !project.environment_files.includes(path))
        if (withdrawn.length > 0) return refused(`${withdrawn.join(", ")} can no longer go to AWS. Look at the files again, then build.`)
        if (isBusy(addressName)) return refused(BUILD_RUNS)
      } else if (building.has(addressName)) return refused(BUILD_RUNS)
      ended.delete(addressName)
      jobs.start(addressName, profile === undefined ? confirmed : { ...confirmed, profile, ...(automatic ? { automatic } : {}) }, ensureImage)
      return DONE
    },
    build(addressName, confirmedAccount) {
      const project = account.project(addressName)
      if (project === undefined) return refused(NOT_SET_UP.message)
      if (project.account !== confirmedAccount) return refused(otherAccount(project.account))
      if (working.has(addressName)) return refused("Work in the AWS account runs for this project. Wait until it ends.")
      if (jobs.running(addressName) && !jobs.checking(addressName)) return refused(SETUP_RUNS)
      if (isBusy(addressName)) return refused(BUILD_RUNS)
      jobs.start(addressName, { account: confirmedAccount, region: project.region, environmentFiles: project.environment_files })
      return DONE
    },
    refresh(addressName, reasons) {
      if (refreshing.has(addressName) || stop.signal.aborted) return
      refreshing.add(addressName)
      void track(refreshImage(addressName, reasons)
        .catch((error: unknown) => { if (!stop.signal.aborted) log.warn("machine image refresh did not start", { error: problemOf(error).message }) })
        .finally(() => { refreshing.delete(addressName) }))
    },
    idle() {
      if (working.size || building.size || refreshing.size || jobs.running() || account.hasBuildFollowers()) return false
      return !machines.today().some(machine => machine.running > 0)
    },
    builds: (addressName) => building.has(addressName) || jobs.running(addressName),
    remove(addressName, { confirmedAccount, everyone }, typed) {
      return start(addressName, "removal", async () => {
        const choice = await removalChoice(addressName, typed)
        if ("problem" in choice) return choice
        // Another project can open while the account is being emptied.
        let localAssessmentsRemain = false
        const interrupt = async (number: string) => {
          removing.add(number)
          await jobs.withdraw(number)
          // Local storage failure must not keep paid machines and their credentials alive.
          try { await access.remove(number) } catch {
            localAssessmentsRemain = true
            log.warn("cloud agents could not clear project access during removal")
          }
          for (const [root, { destination }] of assessments) if (destination.account === number) assessments.delete(root)
          changed()
        }
        const result = await account.remove({ ...choice, confirmedAccount, interrupt, ...(everyone === true ? { everyone } : {}) })
          .finally(() => { removing.delete(confirmedAccount) })
        if (result.kind === "account-changed") return { problem: accountChanged(choice.profile, result.account) }
        for (const root of buildProblems.keys()) if (account.project(root) === undefined) buildProblems.delete(root)
        if (!localAssessmentsRemain) return { remaining: result.remaining }
        return { remaining: [...result.remaining, {
          object: "local access assessments", reason: "Flywheel could not clear saved access assessments on this computer. Check local storage and repeat removal before setting up again.",
        }] }
      })
    },
    async place(addressName, agents) {
      try { await account.placeAgents(addressName, agents) } catch (error) { return refused(problemOf(error).message) }
      await jobs.withdrawInactive()
      if (agents === "default") openProject(addressName)
      log.info("place of a project's agents changed", { agents })
      return DONE
    },
    async allowFile(addressName, path, allowed) {
      try { await account.allowEnvironmentFile(addressName, path, allowed) } catch (error) { return refused(problemOf(error).message) }
      log.info("environment file for cloud machines changed", { allowed })
      return DONE
    },
    async dispose() {
      stop.abort(new Error("Flywheel is stopping."))
      stopAccount()
      stopMachines()
      listeners.clear()
      await Promise.all([...runs, jobs.settled()])
    },
  }
}
