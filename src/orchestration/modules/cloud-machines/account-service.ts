import { userInfo } from "node:os"
import { processLoginShellPath } from "../../../infra/environment/login-shell-path.js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { createOrderedLane } from "../../../infra/async/ordered-lane.js"
import { abortableSleep } from "../../../infra/timing/abort.js"
import { ownedCommandRunner } from "../../../infra/owned-command.js"
import type { LauncherScope } from "../../../infra/process-supervisor.js"
import type { ServeLane } from "../../../infra/platform/cli-subprocess.js"
import type { AccountModuleService } from "../../app-service/account/projects/account-module-services.js"
import type { RuntimeConfigOwner } from "../../config/runtime-config-owner.js"
import { removeAccountObjects, type RemovalReport } from "./account-removal.js"
import { imageArn, imageName } from "./account/account-objects.js"
import { createAccountObjects, inspectAccount, type SetupRefusal } from "./account/account-setup.js"
import type { AccountObject } from "./account/foreign-object.js"
import { machineHourPrice } from "./account/machine-price.js"
import { createAwsCliCredentials } from "./aws/aws-cli-credentials.js"
import { createAwsClient, type AwsClient, type OpenBucket } from "./aws/aws-client.js"
import { AwsError } from "./aws/aws-error.js"
import type { AwsCredentialSource } from "./aws/aws-signature.js"
import { cloudMachinesProjects, writeCloudMachinesProject, type CloudMachinesProject } from "./config.js"
import { buildImage, followBuild, type ImageArchive, type ImageBuildPorts, type ImageTarget } from "./image/image-build.js"
import { createImageStore, type StoredImage } from "./image/image-store.js"
import { createCloudIdentityCredentials } from "./identity/identity-credentials.js"
import { createCloudIdentityStore, type CloudPlace } from "./identity/identity-store.js"

const log = Log.create({ service: "cloud-machines" })

/** A new identity works after some seconds. 10 seconds were measured. */
const FIRST_SESSION_POLL_MS = 2_000
const FIRST_SESSION_POLLS = 45

interface AccountChoice { readonly profile: string; readonly region: string }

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
  readonly arn: string
}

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
  /** Reads the account and creates nothing. */
  plan(choice: AccountChoice): Promise<SetupPlan>
  /** Creates, adopts, or repairs the account's objects, waits until the cloud identity works, and records the project's
   *  choice. The caller passes the account number that the person said yes to. */
  setUp(choice: AccountChoice & { readonly projectRoot: string; readonly confirmedAccount: string }): Promise<SetupResult>
  /** The person's choice for a project, or undefined for one that is not set up. */
  project(projectRoot: string): CloudMachinesProject | undefined
  placeAgents(projectRoot: string, agents: CloudMachinesProject["agents"]): Promise<void>
  /** Reads local state only. */
  image(projectRoot: string): ImageStatus | undefined
  /** Builds the project's image and answers its status after the build, which can be `failed`. Rejects when a build
   *  of this project runs already, and when this one cannot start or be followed. A setup or removal that runs ends
   *  first, and a removal in the account ends the wait for each build. */
  build(projectRoot: string, archive: ImageArchive): Promise<ImageStatus>
  /** Follows a build that `image` shows as building to its end. It joins a follower that runs. */
  followBuild(projectRoot: string): Promise<ImageStatus>
  /** Removes this installation's images and cloud identity, and the bucket and the build role when no other
   *  installation needs them. With `everyone` it removes those of every installation in the account. It forgets the
   *  choice and the image of each project whose region holds nothing of this installation any more. The caller passes the
   *  account number that the person said yes to. */
  remove(choice: AccountChoice & { readonly confirmedAccount: string; readonly everyone?: true }): Promise<RemovalResult>
}

export interface CloudMachinesAccountServiceOptions {
  readonly userDataRoot: string
  readonly lane: ServeLane
  readonly config: Pick<RuntimeConfigOwner, "snapshot" | "mutateSection">
  readonly launcher: Pick<LauncherScope, "spawnOwned">
  /** The person's sign-in of a profile. */
  readonly signIn?: (profile: string) => AwsCredentialSource
  readonly fetch?: typeof fetch
  readonly openBucket?: OpenBucket
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  readonly user?: string
}

/** Starts nothing and calls nobody until a project is set up. For a project with a build that an earlier process
 *  left, it continues to follow that build. */
export function createCloudMachinesAccountService(options: CloudMachinesAccountServiceOptions): CloudMachinesAccountService {
  const stop = new AbortController()
  const store = createImageStore(options.userDataRoot, options.lane)
  const request = options.fetch ?? fetch
  const user = options.user ?? userInfo().username
  const identities = createCloudIdentityStore(options.userDataRoot, options.lane)
  const sleep = options.sleep ?? abortableSleep
  const openSignIn = options.signIn ?? ((profile) => createAwsCliCredentials({ run: ownedCommandRunner(options.launcher), loginShellPath: processLoginShellPath.current }, profile))
  /** The credentials of each cloud identity, which stay valid for an hour, by account and region. */
  const sessions = new Map<string, AwsCredentialSource>()
  /** One setup or removal at a time, because two setups would each make a trust anchor and break the other's. A build
   *  also starts here, so that none starts during a removal, which would not see its image. */
  const accountLane = createOrderedLane()
  /** The builds that this process follows, by image ARN. */
  const followed = new Map<string, Follower>()

  const client = (credentials: AwsCredentialSource, region: string, signal = stop.signal): AwsClient =>
    createAwsClient({ credentials, region, signal, fetch: request, sleep, ...(options.openBucket === undefined ? {} : { openBucket: options.openBucket }) })

  function identityOf(place: CloudPlace): AwsCredentialSource {
    const key = `${place.account}/${place.region}`
    const source = sessions.get(key) ?? createCloudIdentityCredentials({ place, identity: () => identities.read(place), signal: stop.signal, fetch: request })
    sessions.set(key, source)
    return source
  }

  /** Waits until AWS accepts a new or changed identity. */
  async function firstSession(place: CloudPlace): Promise<void> {
    // The earlier credentials would hide that AWS does not accept the identity yet.
    sessions.delete(`${place.account}/${place.region}`)
    for (let polls = 1; ; polls += 1) {
      try {
        await identityOf(place).current()
        return
      } catch (error) {
        const passes = error instanceof AwsError && ["identity-refused", "service-fault", "throttled"].includes(error.failure.kind)
        if (!passes || polls >= FIRST_SESSION_POLLS) throw error
        await sleep(FIRST_SESSION_POLL_MS, stop.signal)
      }
    }
  }

  const projects = (): ReadonlyMap<string, CloudMachinesProject> => cloudMachinesProjects(options.config)

  function target(projectRoot: string, { account, region }: CloudMachinesProject, installation: string): ImageTarget {
    const name = imageName({ lane: options.lane, installation, user, projectRoot })
    return { account, name, arn: imageArn(account, region, name), installation, projectRoot }
  }

  function image(projectRoot: string): ImageStatus | undefined {
    const project = projects().get(projectRoot)
    const installation = store.installation()
    if (project === undefined || installation === undefined) return undefined
    const { arn } = target(projectRoot, project, installation)
    const stored = store.images().get(arn)
    return {
      arn,
      state: stored?.build !== undefined ? "building" : stored?.failure !== undefined ? "failed" : stored?.active !== undefined ? "ready" : "none",
      ...(stored?.active === undefined ? {} : { active: stored.active }),
      ...(stored?.failure === undefined ? {} : { failure: stored.failure }),
    }
  }

  function requireImage(projectRoot: string): ImageStatus {
    const status = image(projectRoot)
    if (status === undefined) throw new Error("Cloud machines are not set up for this project.")
    return status
  }

  /** Runs `work` as the one follower of the image's build. Called in the account lane, which does not wait for its end. */
  function follow(projectRoot: string, work: (ports: ImageBuildPorts, of: ImageTarget) => Promise<void>): Follower {
    stop.signal.throwIfAborted()
    const project = projects().get(projectRoot)
    const installation = store.installation()
    if (project === undefined || installation === undefined) throw new Error("Cloud machines are not set up for this project.")
    const of = target(projectRoot, project, installation)
    const cut = new AbortController()
    const signal = AbortSignal.any([stop.signal, cut.signal])
    const follower: Follower = {
      account: project.account,
      ended: work({ aws: client(identityOf(project), project.region, signal), store, signal, sleep }, of).finally(() => { followed.delete(of.arn) }),
      cut: (reason) => { cut.abort(reason) },
    }
    followed.set(of.arn, follower)
    return follower
  }

  async function continueBuild(projectRoot: string): Promise<ImageStatus> {
    const { ended } = await accountLane.run(() => followed.get(requireImage(projectRoot).arn) ?? follow(projectRoot, followBuild))
    await ended
    return requireImage(projectRoot)
  }

  function followRunningBuilds(): void {
    for (const projectRoot of projects().keys()) {
      if (image(projectRoot)?.state !== "building") continue
      void continueBuild(projectRoot).catch((error: unknown) => {
        if (!stop.signal.aborted) log.warn("machine image build is not followed", { error: errorMessage(error) })
      })
    }
  }
  followRunningBuilds()

  /** Ends each follower in the account, so that none records a build or starts one at AWS during a removal. */
  async function cutFollowers(account: string): Promise<void> {
    const followers = [...followed.values()].filter((follower) => follower.account === account)
    for (const { cut } of followers) cut(new Error("Cloud machines are being removed from this AWS account."))
    await Promise.allSettled(followers.map(({ ended }) => ended))
  }

  /** Forgets everything about a region where nothing of this installation is left, also an image that was gone before. */
  async function forget(place: CloudPlace): Promise<void> {
    for (const arn of store.images().keys()) if (arn.startsWith(imageArn(place.account, place.region, ""))) await store.update(arn, () => undefined)
    for (const [projectRoot, project] of projects()) {
      if (project.account === place.account && project.region === place.region) await writeCloudMachinesProject(options.config, projectRoot, undefined)
    }
    if (identities.read(place) !== undefined) await identities.write(place, undefined)
    sessions.delete(`${place.account}/${place.region}`)
  }

  return {
    async plan(choice) {
      const aws = client(openSignIn(choice.profile), choice.region)
      const [account, usdPerMachineHour] = await Promise.all([aws.account(), machineHourPrice(choice.region, request, stop.signal)])
      if (usdPerMachineHour === undefined) return { kind: "region-unsupported" }
      const inspection = await inspectAccount(aws, { account, installation: await store.identify(), identity: identities.read({ account, region: choice.region }) })
      return inspection.kind === "objects" ? { kind: "plan", account, objects: inspection.objects, usdPerMachineHour } : { ...inspection, account }
    },
    setUp: ({ profile, region, projectRoot, confirmedAccount }) => accountLane.run(async () => {
      const aws = client(openSignIn(profile), region)
      const account = await aws.account()
      if (account !== confirmedAccount) return { kind: "account-changed", account }
      const place = { account, region }
      const result = await createAccountObjects(aws, { account, installation: await store.identify(), identity: identities.read(place) })
      log.info("cloud machine account setup ended", { region, outcome: result.kind, ...(result.kind === "ready" ? {} : { leftBehind: result.leftBehind }), ...(result.kind === "rights-missing" ? { permission: result.permission } : {}) })
      if (result.kind !== "ready") return result
      await identities.write(place, result.identity)
      await firstSession(place)
      await writeCloudMachinesProject(options.config, projectRoot, { profile, region, account, agents: projects().get(projectRoot)?.agents ?? "cloud-machines" })
      // A refused identity stops the follower of a build, and this setup can have repaired it.
      followRunningBuilds()
      return { kind: "ready" }
    }),
    project: (projectRoot) => projects().get(projectRoot),
    async placeAgents(projectRoot, agents) {
      const project = projects().get(projectRoot)
      if (project === undefined) throw new Error("Cloud machines are not set up for this project.")
      await writeCloudMachinesProject(options.config, projectRoot, { ...project, agents })
    },
    image,
    async build(projectRoot, archive) {
      const { ended } = await accountLane.run(() => {
        const status = requireImage(projectRoot)
        if (status.state === "building" || followed.has(status.arn)) throw new Error("A build of this project's machine image is running.")
        return follow(projectRoot, (ports, of) => buildImage(ports, of, archive))
      })
      await ended
      return requireImage(projectRoot)
    },
    followBuild: continueBuild,
    remove: ({ profile, region, confirmedAccount, everyone }) => accountLane.run(async () => {
      const signIn = openSignIn(profile)
      const account = await client(signIn, region).account()
      if (account !== confirmedAccount) return { kind: "account-changed", account }
      const own = await store.identify()
      await cutFollowers(account)
      try {
        const report = await removeAccountObjects({
          account, regions: [region, ...identities.regions(account)], installation: everyone === true ? undefined : own,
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
