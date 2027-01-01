import { processLoginShellPath } from "../../../../infra/environment/login-shell-path.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { createOrderedLane } from "../../../../infra/async/ordered-lane.js"
import { abortableSleep } from "../../../../infra/timing/abort.js"
import { ownedCommandRunner } from "../../../../infra/owned-command.js"
import type { LauncherScope } from "../../../../infra/process-supervisor.js"
import type { ServeLane } from "../../../../infra/platform/cli-subprocess.js"
import type { AccountModuleService } from "../../../app-service/account/projects/account-module-services.js"
import type { RuntimeConfigOwner } from "../../../config/runtime-config-owner.js"
import { inspectRemoval, removeAccountObjects, type RemovalInspection, type RemovalReport } from "./account-removal.js"
import type { MachineCertificateSchema, MachineRegistration } from "../../../../protocol/modules/cloud-agents/account-requests.js"
import { acceptRegistration, prepareMachine } from "./managed-installation.js"
import { isImageIn } from "../account/account-objects.js"
import { createAccountObjects, inspectAccount, type SetupRefusal } from "../account/account-setup.js"
import type { AccountObject } from "../account/foreign-object.js"
import { lambdaRegions, machineHourPrice } from "../account/machine-price.js"
import { createAwsCli, type AwsCli } from "../aws/aws-cli.js"
import { createAwsCliCredentials } from "../aws/aws-cli-credentials.js"
import { createAwsClient, type AwsClient, type OpenBucket } from "../aws/aws-client.js"
import { AwsError } from "../aws/aws-error.js"
import type { AwsCredentialSource } from "../aws/aws-signature.js"
import { changeCloudAgentsProject, cloudAgentsConfig, cloudAgentsProject, cloudAgentsProjects, editCloudAgents, sameDestination, type CloudAgentsProject } from "../config.js"
import { buildImage, followBuild, forgetDeletedVersion, type ImageArchive, type ImageBuildPorts, type ImageOwner } from "../image/image-build.js"
import { createImageStore, type ImageStore, type StoredBuild, type StoredImage } from "../image/image-store.js"
import { createCloudIdentityCredentials } from "../aws/identity/identity-credentials.js"
import { createCloudIdentityStore, type CloudPlace } from "../aws/identity/identity-store.js"

const log = Log.create({ service: "cloud-agents" })

const keyOf = ({ account, region }: CloudPlace): string => `${account}/${region}`

/** A new identity works after some seconds. 10 seconds were measured. */
const FIRST_SESSION_POLL_MS = 2_000
const FIRST_SESSION_POLLS = 45

export interface AccountChoice { readonly profile: string; readonly region: string }

/** What a person reads before the one question of the setup (PI-CLOUD-001). */
type SetupPlan =
  | { readonly kind: "plan"; readonly account: string; readonly objects: readonly AccountObject[]; readonly usdPerMachineHour: number }
  | { readonly kind: "region-unsupported" }
  | (SetupRefusal & { readonly account: string })

/** The profile now reaches another account than the one that the person confirmed. Nothing was changed there. */
interface AccountChanged { readonly kind: "account-changed"; readonly account: string }

type SetupResult = { readonly kind: "ready" } | AccountChanged | SetupRefusal

type RemovalResult = ({ readonly kind: "removed" } & RemovalReport) | AccountChanged

/** The project's image. `active` serves in every state that has it. */
interface ImageStatus extends Pick<StoredImage, "active" | "failure"> {
  readonly state: "none" | "building" | "ready" | "failed"
  /** Absent until the project's first build in its account and region. Another image has another ARN. */
  readonly arn?: string
  /** The build that runs. `followed` is false when this process does not learn its end, such as after AWS refused the
   *  cloud identity. */
  readonly build?: Pick<StoredBuild, "phase" | "startedAt"> & { readonly followed: boolean }
}

/** What the person confirmed for a build, as it was when the files were packed. */
type ConfirmedBuild = Pick<CloudAgentsProject, "account" | "region" | "environment_files" | "inherited">

/** A build that this process follows. */
interface Follower {
  readonly account: string
  /** Settles when nobody follows the build any more. */
  readonly ended: Promise<void>
  /** Ends the wait for the build, which can continue at AWS. */
  readonly cut: (reason: Error) => void
}

/** The account side of cloud machines. It outlives every project's executor, so a restart of an executor cuts no
 *  upload. `plan`, `setUp`, and `remove` use the person's AWS sign-in, and builds use the cloud identity, so no build
 *  needs a person. A call that needs AWS rejects with an `AwsError`, and none waits for a sign-in. */
export interface CloudMachinesAccountService extends AccountModuleService {
  /** Hears each change of a project's choice, of an image, of whether its build is followed, and of an identity that AWS
   *  refuses, until the returned function runs. */
  subscribe(listener: () => void): () => void
  /** The person's AWS CLI, whose profiles the setup offers. */
  readonly cli: Pick<AwsCli, "profiles" | "setting" | "signIn">
  /** The regions that a setup offers. */
  regions(): Promise<readonly string[]>
  /** AWS's list price of one machine hour, or undefined for a region without cloud machines. */
  price(region: string): Promise<number | undefined>
  /** Reads the account and creates nothing. */
  plan(choice: AccountChoice): Promise<SetupPlan>
  /** Creates, adopts, or repairs the account's objects, waits until the cloud identity works, and records the project's
   *  choice. The caller passes the account number that the person said yes to. */
  setUp(choice: AccountChoice & {
    readonly addressName: string
    readonly confirmedAccount: string
    /** Record global consent with the project only after the cloud identity works. */
    readonly automatic?: true | undefined
    /** The untracked environment files that can go to AWS. Without it the project keeps those of the same destination. */
    readonly environmentFiles?: readonly string[] | undefined
    /** Keeps a setup that waits for other work in the account from starting. */
    readonly signal?: AbortSignal
  }): Promise<SetupResult>
  /** Returns the managed installation's public authority, never the signing key. */
  machineCertificate(): Promise<typeof MachineCertificateSchema.Type>
  /** Proves a registration against AWS before publishing the identity and project. */
  registerMachine(addressName: string, registration: MachineRegistration): Promise<void>
  /** The person's choice for a project, or undefined for one that is not set up. */
  project(addressName: string): CloudAgentsProject | undefined
  /** Every project that is set up, by its `address.name`. */
  projects(): ReadonlyMap<string, CloudAgentsProject>
  /** The confirmed default on this computer, if enabled. */
  automatic(): (AccountChoice & CloudPlace) | undefined
  /** Enable from a configured project or disable from anywhere. Reject stale or conflicting choices. */
  setAutomatic(addressName: string, choice: { readonly enabled: boolean; readonly confirmedAccount: string; readonly region: string }): Promise<void>
  /** Join or resume the matching default without calling AWS. False if consent or the identity is absent. */
  enroll(addressName: string, confirmed: CloudPlace): Promise<boolean>
  /** Choose an explicit placement or follow the matching global destination. */
  placeAgents(addressName: string, agents: CloudAgentsProject["agents"] | "default"): Promise<void>
  /** Records whether one untracked environment file of the project can go to AWS (PI-CLOUD-006). */
  allowEnvironmentFile(addressName: string, path: string, allowed: boolean): Promise<void>
  /** Why AWS refuses the cloud identity that the project uses, from a refused build until the identity works again. */
  identityRefusal(addressName: string): string | undefined
  /** Reads local state only. */
  image(addressName: string): ImageStatus | undefined
  /** Asks AWS whether it still has the active image. When not, it forgets that the image is active and why an earlier build
   *  failed, and answers true. */
  checkImage(addressName: string): Promise<boolean>
  /** Builds the project's image and answers its status after the build, which can be `failed`. Rejects when a build
   *  of this project runs already, and when this one cannot start or be followed. A setup or removal that runs ends
   *  first, and a removal in the account ends the wait for each build. Rejects before anything goes to AWS when the
   *  project now uses another account or region than `confirmed`, allows fewer files or no longer follows a confirmed default. Disposes of the
   *  archive after the upload. When the upload did not end, the caller does. The result in `image` keeps `attempt`.
   *  `signal` keeps a build that waits for other work in the account from starting. */
  build(addressName: string, archive: ImageArchive, confirmed: ConfirmedBuild, options?: { readonly attempt?: string | undefined; readonly signal?: AbortSignal | undefined }): Promise<ImageStatus>
  /** Includes builds still followed at a project's previous destination. */
  hasBuildFollowers(): boolean

  /** Follows a build that `image` shows as building to its end. It joins a follower that runs. `signal` keeps one that
   *  waits for other work in the account from starting. */
  followBuild(addressName: string, signal?: AbortSignal): Promise<ImageStatus>
  /** What `remove` would take, read with the person's sign-in. */
  planRemoval(choice: AccountChoice): Promise<{ readonly account: string } & RemovalInspection>
  /** Removes this installation's images and cloud identity, and the bucket and the build role when no other
   *  installation needs them. With `everyone` it removes those of every installation in the account. It forgets the
   *  choice and the image of each project whose region holds nothing of this installation any more. The caller passes the
   *  account number that the person said yes to. `interrupt` runs once that number proved right and before anything is
   *  deleted, so that the caller ends its own work in the account. No setup, build, or other removal starts before it
   *  settled, so it must not wait for one. */
  remove(choice: AccountChoice & { readonly confirmedAccount: string; readonly everyone?: true; readonly interrupt?: (account: string) => Promise<void> }): Promise<RemovalResult>
}

export interface CloudMachinesAccountServiceOptions {
  readonly userDataRoot: string
  readonly lane: ServeLane
  readonly config: Pick<RuntimeConfigOwner, "snapshot" | "mutateSection">
  readonly launcher: Pick<LauncherScope, "spawnOwned">
  readonly managedMachine?: () => Promise<string>
  readonly cli?: AwsCli
  /** The person's sign-in of a profile. */
  readonly signIn?: (profile: string) => AwsCredentialSource
  readonly fetch?: typeof fetch
  readonly openBucket?: OpenBucket
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

/** Starts nothing and calls nobody until a project is set up. For a project with a build that an earlier process
 *  left, it continues to follow that build. */
export function createCloudMachinesAccountService(options: CloudMachinesAccountServiceOptions): CloudMachinesAccountService {
  const stop = new AbortController()
  const listeners = new Set<() => void>()
  const changed = (): void => { for (const listener of listeners) listener() }
  const stored = createImageStore(options.userDataRoot, options.lane)
  const store: ImageStore = {
    ...stored,
    async update(...record) { await stored.update(...record); changed() },
    async replace(...record) { await stored.replace(...record); changed() },
  }
  const edit = async (root: string | undefined, update: Parameters<typeof editCloudAgents>[2]): Promise<void> => {
    if (await editCloudAgents(options.config, root, update)) changed()
  }
  function requireAvailable(destination: CloudPlace, automatic: CloudPlace | undefined, project?: CloudPlace): void {
    if (automatic && !sameDestination(destination, automatic)) throw new Error("Turn off automatic setup for the other AWS destination first.")
    if (project && !sameDestination(destination, project)) throw new Error("This project already uses a different AWS destination.")
  }
  const request = options.fetch ?? fetch
  const identities = createCloudIdentityStore(options.userDataRoot, options.lane)
  const sleep = options.sleep ?? abortableSleep
  const cli = options.cli ?? createAwsCli({ run: ownedCommandRunner(options.launcher), loginShellPath: processLoginShellPath.current })
  const openSignIn = options.signIn ?? ((profile) => createAwsCliCredentials(cli, profile))
  const prices = new Map<string, number>()
  /** Why AWS refuses a cloud identity, by account and region. */
  const refusals = new Map<string, string>()
  /** The credentials of each cloud identity, which stay valid for an hour, by account and region. */
  const sessions = new Map<string, AwsCredentialSource>()
  /** One setup or removal at a time, because two setups would each make a trust anchor and break the other's. A build
   *  also starts here, so that none starts during a removal, which would not see its image. */
  const accountLane = createOrderedLane()
  /** The builds that this process follows, by project, account, and region. */
  const followed = new Map<string, Follower>()
  const followerKey = (addressName: string, place: CloudPlace): string => `${keyOf(place)} ${addressName}`

  const client = (credentials: AwsCredentialSource, region: string, signal = stop.signal): AwsClient =>
    createAwsClient({ credentials, region, signal, fetch: request, sleep, ...(options.openBucket === undefined ? {} : { openBucket: options.openBucket }) })

  async function price(region: string): Promise<number | undefined> {
    const known = prices.get(region) ?? await machineHourPrice(region, request, stop.signal)
    if (known !== undefined) prices.set(region, known)
    return known
  }

  function identityOf(place: CloudPlace): AwsCredentialSource {
    const key = keyOf(place)
    const source = sessions.get(key) ?? createCloudIdentityCredentials({ place, identity: () => identities.read(place), signal: stop.signal, fetch: request })
    sessions.set(key, source)
    return source
  }

  /** Waits until AWS accepts a new or changed identity. */
  async function firstSession(place: CloudPlace, source?: AwsCredentialSource): Promise<void> {
    // The earlier credentials would hide that AWS does not accept the identity yet.
    sessions.delete(keyOf(place))
    for (let polls = 1; ; polls += 1) {
      try {
        await (source ?? identityOf(place)).current()
        refusals.delete(keyOf(place))
        return
      } catch (error) {
        const passes = error instanceof AwsError && ["identity-refused", "service-fault", "unreachable", "throttled"].includes(error.failure.kind)
        if (!passes || polls >= FIRST_SESSION_POLLS) throw error
        await sleep(FIRST_SESSION_POLL_MS, stop.signal)
      }
    }
  }

  async function recordSetup(addressName: string, destination: AccountChoice & CloudPlace, environmentFiles?: readonly string[], automatic?: true): Promise<void> {
    await edit(addressName, (before, current) => {
      if (automatic) {
        requireAvailable(destination, current, before)
        // A restart can replay the original confirmation after a later edit or opt-out.
        if (before) return {}
      }
      const project = {
        ...destination,
        agents: before?.agents ?? (automatic ? "default" : "cloud-machines"),
        environment_files: environmentFiles ?? (before && sameDestination(before, destination) ? before.environment_files : []),
      } as const
      return automatic ? { project, automatic: destination } : { project }
    })
    // A refused identity stops the follower of a build, and this setup can have repaired it.
    followRunningBuilds()
  }

  async function managedIdentity() {
    if (options.lane !== "installed") throw new Error("Managed setup requires the installed Flywheel service.")
    return prepareMachine(store, identities, options.managedMachine)
  }

  const projects = (): ReadonlyMap<string, CloudAgentsProject> => cloudAgentsProjects(options.config)

  function image(addressName: string): ImageStatus | undefined {
    const project = cloudAgentsProject(options.config, addressName)
    if (project === undefined) return undefined
    const known = store.imageOf(addressName, project)
    if (known === undefined) return { state: "none" }
    const { arn, image: { active, build, failure } } = known
    return {
      arn,
      state: build !== undefined ? "building" : failure !== undefined ? "failed" : active !== undefined ? "ready" : "none",
      ...(build === undefined ? {} : { build: { ...build, followed: followed.has(followerKey(addressName, project)) } }),
      ...(active === undefined ? {} : { active }),
      ...(failure === undefined ? {} : { failure }),
    }
  }

  function setUpOnly<T>(found: T | undefined): T {
    if (found === undefined) throw new Error("Cloud agents are not set up for this project.")
    return found
  }
  const requireImage = (addressName: string): ImageStatus => setUpOnly(image(addressName))

  /** A setup and a change of the allowed files can end while the files of a build are packed, and until their upload. */
  function requireConfirmed(addressName: string, confirmed: ConfirmedBuild): void {
    const { account, region, environment_files, inherited, agents } = setUpOnly(cloudAgentsProject(options.config, addressName))
    if (confirmed.inherited && (!inherited || agents !== "cloud-machines")) throw new Error("Automatic setup is no longer on for this project, so nothing was sent.")
    if (account !== confirmed.account || region !== confirmed.region) throw new Error(`This project uses AWS account ${account} in ${region} now, so nothing was sent. Look at it again, then build.`)
    const withdrawn = confirmed.environment_files.filter((path) => !environment_files.includes(path))
    if (withdrawn.length > 0) throw new Error(`${withdrawn.join(", ")} can no longer go to AWS, so nothing was sent. Build again without it.`)
  }

  /** The follower of the project's build in the account and region that it uses now. */
  const followerOf = (addressName: string): Follower | undefined => followed.get(followerKey(addressName, setUpOnly(cloudAgentsProject(options.config, addressName))))

  /** Runs `work` as the one follower of the project's build. Called in the account lane, which does not wait for its end. */
  function follow(addressName: string, work: (ports: ImageBuildPorts, of: ImageOwner) => Promise<void>): Follower {
    stop.signal.throwIfAborted()
    const project = setUpOnly(cloudAgentsProject(options.config, addressName))
    const of = { account: project.account, lane: options.lane, installation: setUpOnly(store.installation()), addressName }
    const key = followerKey(addressName, project)
    const cut = new AbortController()
    const signal = AbortSignal.any([stop.signal, cut.signal])
    const follower: Follower = {
      account: project.account,
      ended: work({ aws: client(identityOf(project), project.region, signal), store, signal, sleep }, of).then(
        () => { refusals.delete(keyOf(project)) },
        (error: unknown) => {
          if (error instanceof AwsError && (error.failure.kind === "identity-refused" || error.failure.kind === "identity-missing")) {
            refusals.set(keyOf(project), error.message)
          }
          throw error
        },
      ).finally(() => {
        followed.delete(key)
        changed()
      }),
      cut: (reason) => { cut.abort(reason) },
    }
    followed.set(key, follower)
    changed()
    return follower
  }

  async function continueBuild(addressName: string, signal?: AbortSignal): Promise<ImageStatus> {
    const { ended } = await accountLane.run(() => {
      signal?.throwIfAborted()
      return followerOf(addressName) ?? follow(addressName, followBuild)
    })
    await ended
    return requireImage(addressName)
  }

  function followRunningBuilds(): void {
    for (const addressName of projects().keys()) {
      if (image(addressName)?.state !== "building") continue
      void continueBuild(addressName).catch((error: unknown) => {
        if (!stop.signal.aborted) log.warn("machine image build is not followed", { error: errorMessage(error) })
      })
    }
  }
  followRunningBuilds()

  /** Ends each follower in the account, so that none records a build or starts one at AWS during a removal. */
  async function cutFollowers(account: string): Promise<void> {
    const followers = [...followed.values()].filter((follower) => follower.account === account)
    for (const { cut } of followers) cut(new Error("Cloud agents are being removed from this AWS account."))
    await Promise.allSettled(followers.map(({ ended }) => ended))
  }

  /** Forgets everything about a region where nothing of this installation is left, also an image that was gone before. */
  async function forget(place: CloudPlace): Promise<void> {
    for (const arn of store.images().keys()) if (isImageIn(arn, place)) await store.update(arn, () => undefined)
    for (const [addressName, project] of projects()) {
      if (project.account === place.account && project.region === place.region) await edit(addressName, () => ({ project: null }))
    }
    if (identities.regions(place.account).includes(place.region)) await identities.write(place, undefined)
    sessions.delete(keyOf(place))
  }

  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    cli, price,
    regions: () => lambdaRegions(request, stop.signal),
    async plan(choice) {
      // The price list is public, so an expired sign-in or a region that is off never hides that a region has no machines.
      const usdPerMachineHour = await price(choice.region)
      if (usdPerMachineHour === undefined) return { kind: "region-unsupported" }
      const aws = client(openSignIn(choice.profile), choice.region)
      const account = await aws.account()
      const inspection = await inspectAccount(aws, { account, installation: await store.identify(), identity: identities.read({ account, region: choice.region }) })
      return inspection.kind === "objects" ? { kind: "plan", account, objects: inspection.objects, usdPerMachineHour } : { ...inspection, account }
    },
    setUp: ({ profile, region, addressName, confirmedAccount, environmentFiles, automatic, signal }) => accountLane.run(async () => {
      signal?.throwIfAborted()
      const destination = { profile, account: confirmedAccount, region }
      if (automatic) {
        const config = cloudAgentsConfig(options.config)
        requireAvailable(destination, config.automatic, config.projects[addressName])
      }
      const aws = client(openSignIn(profile), region)
      const account = await aws.account()
      if (account !== confirmedAccount) return { kind: "account-changed", account }
      const place = { account, region }
      const result = await createAccountObjects(aws, { account, installation: await store.identify(), identity: identities.read(place) })
      log.info("cloud machine account setup ended", { region, outcome: result.kind, ...(result.kind === "ready" ? {} : { leftBehind: result.leftBehind }), ...(result.kind === "rights-missing" ? { permission: result.permission } : {}) })
      if (result.kind !== "ready") return result
      await identities.write(place, result.identity)
      await firstSession(place)
      await recordSetup(addressName, destination, environmentFiles, automatic)
      return { kind: "ready" }
    }),
    machineCertificate: () => accountLane.run(async () => {
      const { machine, authority } = await managedIdentity()
      return { ...machine, authority }
    }),
    registerMachine: (addressName, registration) => accountLane.run(async () => {
      const prepared = await managedIdentity()
      const identity = acceptRegistration(prepared, registration)
      const { account, region } = prepared.machine
      const place = { account, region }
      requireAvailable(place, undefined, cloudAgentsProject(options.config, addressName))
      await firstSession(place, createCloudIdentityCredentials({ place, identity: () => identity, signal: stop.signal, fetch: request }))
      await identities.write(place, identity)
      await recordSetup(addressName, { ...place, profile: registration.profile })
      log.info("cloud machine account setup ended", { region, outcome: "registered" })
    }),
    project: (addressName) => cloudAgentsProject(options.config, addressName),
    projects,
    automatic: () => cloudAgentsConfig(options.config).automatic,
    setAutomatic: (root, { enabled, confirmedAccount, region }) => accountLane.run(() => edit(root, (project, automatic) => {
      const target = enabled ? project : automatic
      if (target?.account !== confirmedAccount || target.region !== region) throw new Error("The AWS account or region changed. Check the cloud agents settings again.")
      if (!enabled) return { automatic: null }
      requireAvailable(target, automatic)
      if (!identities.read(target)) throw new Error("Set up the cloud identity for this AWS account and region first.")
      return { automatic: { account: confirmedAccount, region, profile: target.profile } }
    })),
    enroll: (root, confirmed) => accountLane.run(async () => {
      let enrolled = false
      await edit(root, (project, automatic) => {
        if (!automatic || !sameDestination(confirmed, automatic)) return {}
        if (project && (project.agents !== "default" || !sameDestination(project, automatic))) return {}
        if (!identities.read(automatic)) return {}
        enrolled = true
        return project ? {} : { project: { ...automatic, agents: "default", environment_files: [] } }
      })
      return enrolled
    }),
    placeAgents: (root, agents) => edit(root, (before, automatic) => {
      const project = setUpOnly(before)
      if (agents === "default" && !sameDestination(project, automatic)) throw new Error("Automatic setup is not on for this project's AWS destination.")
      return { project: { ...project, agents } }
    }),
    allowEnvironmentFile: async (addressName, path, allowed) => {
      await changeCloudAgentsProject(options.config, addressName, (before) => {
        const project = setUpOnly(before)
        const others = project.environment_files.filter((file) => file !== path)
        return { ...project, environment_files: allowed ? [...others, path] : others }
      })
      changed()
    },
    identityRefusal(addressName) {
      const project = cloudAgentsProject(options.config, addressName)
      return project && refusals.get(keyOf(project))
    },
    image,
    // In the account lane, so that no build of this process starts meanwhile and no removal runs.
    checkImage: (addressName) => accountLane.run(async () => {
      const project = setUpOnly(cloudAgentsProject(options.config, addressName))
      return await forgetDeletedVersion({ aws: client(identityOf(project), project.region), store }, { account: project.account, addressName })
    }),
    async build(addressName, archive, confirmed, { attempt, signal } = {}) {
      const { ended } = await accountLane.run(() => {
        signal?.throwIfAborted()
        requireConfirmed(addressName, confirmed)
        if (requireImage(addressName).state === "building" || followerOf(addressName) !== undefined) throw new Error("A build of this project's machine image is running.")
        return follow(addressName, (ports, of) => buildImage(ports, of, archive, () => {
          if (confirmed.inherited) signal?.throwIfAborted()
          requireConfirmed(addressName, confirmed)
        }, attempt))
      })
      await ended
      return requireImage(addressName)
    },
    hasBuildFollowers: () => followed.size > 0,
    followBuild: continueBuild,
    async planRemoval({ profile, region }) {
      const signIn = openSignIn(profile)
      const account = await client(signIn, region).account()
      return { account, ...await inspectRemoval({ account, regions: [region, ...identities.regions(account)], installation: await store.identify(), client: (of) => client(signIn, of) }) }
    },
    remove: ({ profile, region, confirmedAccount, everyone, interrupt }) => accountLane.run(async () => {
      const signIn = openSignIn(profile)
      const account = await client(signIn, region).account()
      if (account !== confirmedAccount) return { kind: "account-changed", account }
      await edit(undefined, (_, automatic) => automatic?.account === account ? { automatic: null } : {})
      await interrupt?.(account)
      const own = await store.identify()
      await cutFollowers(account)
      try {
        const report = await removeAccountObjects({
          account, regions: [region, ...identities.regions(account)], installation: everyone === true ? undefined : own, known: [...store.images().keys()],
          client: (of) => client(signIn, of), signal: stop.signal, sleep,
        })
        // In a region that is not emptied, an image can be gone while something else stays.
        for (const arn of report.images) await store.update(arn, () => undefined)
        for (const emptied of report.regions) await forget({ account, region: emptied })
        log.info("cloud machine removal ended", { images: report.images.length, regions: report.regions, remaining: report.remaining.length, everyone: everyone === true })
        return { kind: "removed", ...report }
      } finally {
        // A build that runs at AWS keeps its image, and its result still counts.
        followRunningBuilds()
      }
    }),
    async dispose() {
      stop.abort(new Error("Flywheel is stopping."))
      await Promise.allSettled([...followed.values()].map(({ ended }) => ended))
    },
  }
}
