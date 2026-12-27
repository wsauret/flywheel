import { randomUUID } from "node:crypto"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { awaitWithAbortSignal } from "../../../../infra/timing/abort.js"
import { CLOUD_AGENTS_SETUP_BUILDS, type CloudAgentsImage, type CloudAgentsProblem, type CloudAgentsView } from "../../../../protocol/modules/cloud-agents.js"
import type { CloudAgentsProject } from "../config.js"
import type { ImageArchive } from "../image/image-build.js"
import type { AccountChoice, CloudMachinesAccountService } from "./account-service.js"
import type { PrepareImage } from "./ports.js"
import { problemOf } from "./problems.js"
import type { ScriptAnswer, ScriptRequest } from "../setup/script-request.js"
import type { SetupStore, StoredSetup } from "./setup-store.js"

const log = Log.create({ service: "cloud-agents" })

type SetupView = NonNullable<CloudAgentsView["setup"]>
/** How a setup ended. `withdrawn` is one whose project was removed from AWS or moved to another account meanwhile. */
type Outcome = { readonly kind: "ready" } | { readonly kind: "withdrawn" } | { readonly kind: "failed"; readonly problem: CloudAgentsProblem; readonly hasLog: boolean }
interface Run { state: Exclude<SetupView["state"], "failed">; readonly cut: AbortController; readonly ended: Promise<void> }

const failed = (problem: CloudAgentsProblem, hasLog = false): Outcome => ({ kind: "failed", problem, hasLog })

/** Asks the project's executor for the setup script. */
export type WriteScript = (projectRoot: string, request: ScriptRequest, signal: AbortSignal) => Promise<ScriptAnswer>

/** What the person confirmed. With `profile` the setup of the AWS account comes first. */
export type ConfirmedSetup = Pick<StoredSetup, "account" | "region" | "environmentFiles" | "profile" | "automatic" | "inherited">

/** One build of a setup. `pack` runs once, and `attempt` names the build in the record of its image. */
export interface SetupBuild {
  readonly confirmed: Pick<CloudAgentsProject, "account" | "region" | "environment_files" | "inherited">
  readonly pack: () => Promise<ImageArchive>
  readonly attempt: string
  readonly signal: AbortSignal
}

export interface SetupJobs {
  /** What the person sees of the project's setup once its AWS account is ready, or undefined when none runs and the last
   *  one did not fail. */
  view(projectRoot: string): SetupView | undefined
  /** The part of a setup that sets up the AWS account: since when it runs, or why it failed. */
  accountWork(projectRoot: string): { readonly startedAt: number; readonly failure?: { readonly at: number; readonly problem: CloudAgentsProblem } } | undefined
  running(projectRoot: string): boolean
  /** Starts the one setup of the project. The caller made sure that none runs and that no build does. */
  start(projectRoot: string, confirmed: ConfirmedSetup): void
  /** Joins pending work and never retries a failed setup. Only a project following this default can start. */
  openProject(projectRoot: string, destination: Pick<ConfirmedSetup, "account" | "region">): void
  /** Cancels only the automatic setups whose authority the person withdrew. */
  withdrawInactive(): Promise<void>
  /** Ends each setup in the AWS account, waits for their ends, and forgets them. It waits for no other work in the
   *  account. */
  withdraw(account: string): Promise<void>
  /** Forgets why the last setup failed, because newer work replaces it. */
  forgetFailure(projectRoot: string): void
  /** Settles once no setup takes a further step, after `signal` aborted. */
  settled(): Promise<void>
}

/** Owns the unattended setups (ARCH-RUNTIME-107). Each one sets up the AWS account when the person chose one, builds the
 *  image from the project's script, lets a model write a missing one, and lets it correct one that made a build fail. Only
 *  a confirmation of the person starts one, and each start allows `CLOUD_AGENTS_SETUP_BUILDS` builds. The confirmation is
 *  on the disk before anything else happens, so a setup that an exit of Flywheel cut goes on where it was. */
export function createSetupJobs({ store, account, prepareImage, setUpAccount, build, image, writeScript, changed, now, signal }: {
  readonly store: SetupStore
  readonly account: Pick<CloudMachinesAccountService, "project" | "image" | "followBuild" | "automatic" | "enroll">
  readonly prepareImage: PrepareImage
  /** Sets up the AWS account for the project, also after an earlier run of the same got part of the way. Answers why it
   *  could not. */
  readonly setUpAccount: (projectRoot: string, choice: AccountChoice & { readonly confirmedAccount: string; readonly environmentFiles: readonly string[]; readonly automatic?: true; readonly signal: AbortSignal }) => Promise<CloudAgentsProblem | undefined>
  /** Builds the image once and settles at its end, whose result `image` tells. */
  readonly build: (projectRoot: string, build: SetupBuild) => Promise<void>
  readonly image: (projectRoot: string) => CloudAgentsImage | null
  readonly writeScript: WriteScript
  readonly changed: () => void
  readonly now: () => number
  /** Ends every setup when Flywheel stops. Their records stay. */
  readonly signal: AbortSignal
}): SetupJobs {
  const setups = readSetups(store)
  const runs = new Map<string, Run>()

  async function save(projectRoot: string, setup: StoredSetup | undefined): Promise<void> {
    if (setup === undefined) setups.delete(projectRoot)
    else setups.set(projectRoot, setup)
    await store.write(projectRoot, setup)
  }

  /** An unconfigured project can join the current default only after its files prove it is supported. */
  function follows(project: CloudAgentsProject | undefined, destination: Pick<ConfirmedSetup, "account" | "region">): boolean {
    const current = account.automatic()
    if (current?.account !== destination.account || current.region !== destination.region) return false
    return project === undefined || (project.inherited === true && project.agents === "cloud-machines" && project.account === destination.account && project.region === destination.region)
  }

  async function work(projectRoot: string, { profile, automatic, ...started }: StoredSetup, run: Pick<Run, "state" | "cut">): Promise<Outcome> {
    const ends = AbortSignal.any([signal, run.cut.signal])
    // A removal of the account waits for this setup, and the account does one thing at a time. So a wait for the account
    // ends with the setup, and the account then does not start what it was asked for.
    const unlessCut = <T>(waits: Promise<T>): Promise<T> => awaitWithAbortSignal(waits, ends)
    const { account: number, region, environmentFiles } = started
    let { builds, attempt } = started
    const show = (state: Run["state"]): void => {
      if (run.state === state) return
      run.state = state
      changed()
    }
    let enrolling = started.inherited && started.builds === 0 && account.project(projectRoot) === undefined
    const stays = (): boolean => {
      ends.throwIfAborted()
      const project = account.project(projectRoot)
      if (started.inherited) return (enrolling || project !== undefined) && follows(project, started)
      return project?.account === number && project.region === region
    }
    /** How the build `name` ended the setup, or undefined for one that failed with a log, which a correction can follow. */
    const endOf = (name: string): Outcome | undefined => {
      const { active, failure } = account.image(projectRoot) ?? {}
      if (active?.attempt === name) return { kind: "ready" }
      // Only the log of a build shows what a script did. Every other end needs a person.
      if (failure?.attempt === name && failure.log !== undefined) return undefined
      const { at: _, hasLog: __, ...problem } = image(projectRoot)?.failure ?? { at: 0, hasLog: false, message: "The machine image could not be built." }
      return failed(problem)
    }

    ends.throwIfAborted()
    if (profile !== undefined) {
      const problem = await unlessCut(setUpAccount(projectRoot, { profile, region, confirmedAccount: number, environmentFiles, signal: ends, ...(automatic ? { automatic } : {}) }))
      if (problem !== undefined) return failed(problem)
      await save(projectRoot, started)
      changed()
    }
    if (!stays()) return { kind: "withdrawn" }
    // An earlier process of Flywheel started this build, or the account's repair lets Flywheel follow it again.
    if (account.image(projectRoot)?.state === "building") {
      show("building")
      await unlessCut(account.followBuild(projectRoot, ends))
    }
    /** An exit of Flywheel kept the last counted build from AWS. It is done again and not counted twice. */
    let again = false
    if (attempt === undefined) {
      if (image(projectRoot)?.state === "ready") return { kind: "ready" }
    } else {
      const { active, failure } = account.image(projectRoot) ?? {}
      again = active?.attempt !== attempt && (failure?.attempt !== attempt || failure.interrupted === true)
      const end = again ? undefined : endOf(attempt)
      if (end !== undefined) return end
    }
    /** No model can get the log of the last build, so only another build can say what the script did. */
    let outdated = false
    for (let wrote = false; ;) {
      if (!stays()) return { kind: "withdrawn" }
      const prepared = await prepareImage(projectRoot, environmentFiles, ends)
      if (prepared.kind === "refused") return enrolling ? { kind: "withdrawn" } : failed({ message: prepared.reason })
      await using reading = new AsyncDisposableStack()
      reading.use(prepared)
      if (enrolling) {
        if (!stays() || !await unlessCut(account.enroll(projectRoot, { account: number, region }))) return { kind: "withdrawn" }
        enrolling = false
      }
      const inputs = await prepared.inputs()
      if (!stays()) return { kind: "withdrawn" }
      const failure = account.image(projectRoot)?.failure
      // A log says something about the script only when that script made it.
      const failedBuild = prepared.setupScript && failure?.log !== undefined && failure.inputs?.setupScript === inputs.setupScript ? { setupScript: inputs.setupScript, ...(failure.inputs.privateFiles === undefined ? {} : { privateFiles: failure.inputs.privateFiles }), reason: failure.reason, log: failure.log } : undefined
      if (failedBuild !== undefined && builds >= CLOUD_AGENTS_SETUP_BUILDS) {
        return failed({ message: `The machine image still fails after ${CLOUD_AGENTS_SETUP_BUILDS} builds. ${failedBuild.reason}`, advice: "Correct .agents/setup by hand, or try again for more builds." }, true)
      }
      if (!prepared.setupScript || (failedBuild !== undefined && !outdated)) {
        if (wrote) return failed({ message: "The setup script did not stay in the project, so there is nothing to build from.", advice: "Check .agents/setup, then try again." })
        // The model takes minutes, and the project is read again after it.
        await reading.disposeAsync()
        show(failedBuild === undefined ? "preparing" : "repairing")
        if (!stays()) return { kind: "withdrawn" }
        let answer: ScriptAnswer
        try {
          answer = await unlessCut(writeScript(projectRoot, failedBuild === undefined ? {} : { failedBuild }, ends))
        } catch (error) {
          ends.throwIfAborted()
          return failed(problemOf(error), failedBuild !== undefined)
        }
        if (answer.kind === "blocked") return failed({ message: answer.reason }, failedBuild !== undefined)
        if (answer.kind === "outdated") {
          log.info("cloud agents setup builds again, because the failed build had other private files", { builds })
          outdated = true
        } else wrote = true
        continue
      }
      wrote = false
      outdated = false
      if (!again) {
        if (builds >= CLOUD_AGENTS_SETUP_BUILDS) return failed({ message: `Setup used its ${CLOUD_AGENTS_SETUP_BUILDS} builds.`, advice: "Try again for more builds." })
        builds += 1
      }
      again = false
      attempt = randomUUID()
      await save(projectRoot, { ...started, builds, attempt })
      // The count of builds changed, also when the state did not.
      run.state = "building"
      changed()
      if (!stays()) return { kind: "withdrawn" }
      // The archive holds the script that was checked above, whatever happens to the file meanwhile.
      const files = reading.move()
      await unlessCut(build(projectRoot, {
        confirmed: { account: number, region, environment_files: environmentFiles, ...(started.inherited ? { inherited: true } : {}) }, attempt, signal: ends,
        async pack() {
          await using _ = files
          return await prepared.archive()
        },
      }))
      if (!stays()) return { kind: "withdrawn" }
      const end = endOf(attempt)
      if (end !== undefined) return end
    }
  }

  function begin(projectRoot: string, setup: StoredSetup): void {
    const { promise: ended, resolve } = Promise.withResolvers<void>()
    const run: Run = { state: setup.builds === 0 ? "preparing" : "building", cut: new AbortController(), ended }
    runs.set(projectRoot, run)
    setups.set(projectRoot, setup)
    changed()
    void (async () => {
      let outcome: Outcome
      try {
        await store.write(projectRoot, setup)
        outcome = await work(projectRoot, setup, run)
      } catch (error) {
        // The record of a setup that a stop cut stays, and the next start goes on from it.
        if (signal.aborted) return
        outcome = run.cut.signal.aborted ? { kind: "withdrawn" } : failed(problemOf(error))
      }
      const last = setups.get(projectRoot) ?? setup
      log.info("cloud agents setup ended", { outcome: outcome.kind, accountReady: last.profile === undefined, builds: last.builds, durationMs: now() - setup.startedAt })
      const record = outcome.kind === "failed" ? { ...last, failure: { at: now(), problem: outcome.problem, hasLog: outcome.hasLog } } : undefined
      await save(projectRoot, record).catch((error: unknown) => { log.warn("cloud agents setup was not recorded", { error: errorMessage(error) }) })
    })().finally(() => {
      runs.delete(projectRoot)
      resolve()
      changed()
    })
  }

  for (const [projectRoot, setup] of setups) if (setup.failure === undefined) {
    log.info("cloud agents setup goes on after a restart", { accountReady: setup.profile === undefined, builds: setup.builds })
    begin(projectRoot, setup)
  }

  return {
    view(projectRoot) {
      const setup = setups.get(projectRoot)
      const run = runs.get(projectRoot)
      if (setup === undefined || setup.profile !== undefined) return undefined
      const { startedAt, builds, failure } = setup
      if (run !== undefined) return { state: run.state, startedAt, builds }
      const project = account.project(projectRoot)
      if (project === undefined) {
        if (!setup.inherited || !follows(project, setup)) return undefined
      } else if (project.account !== setup.account || project.region !== setup.region) return undefined
      return failure && { state: "failed", startedAt, builds, problem: failure.problem, hasLog: failure.hasLog }
    },
    accountWork(projectRoot) {
      const setup = setups.get(projectRoot)
      if (setup?.profile === undefined) return undefined
      const { startedAt, failure } = setup
      return { startedAt, ...(failure === undefined ? {} : { failure: { at: failure.at, problem: failure.problem } }) }
    },
    running: (projectRoot) => runs.has(projectRoot),
    start(projectRoot, confirmed) {
      log.info("cloud agents setup started", { region: confirmed.region, setsUpAccount: confirmed.profile !== undefined, inherited: confirmed.inherited === true })
      begin(projectRoot, { ...confirmed, startedAt: now(), builds: 0 })
    },
    openProject(projectRoot, { account: number, region }) {
      const project = account.project(projectRoot)
      if (setups.has(projectRoot) || !follows(project, { account: number, region })) return
      this.start(projectRoot, { account: number, region, inherited: true, environmentFiles: project?.environment_files ?? [] })
    },
    async withdrawInactive() {
      const ending: Promise<void>[] = []
      for (const [root, run] of runs) {
        const setup = setups.get(root)
        if (!setup?.inherited || follows(account.project(root), setup)) continue
        run.cut.abort(new Error("Automatic setup is off for this project."))
        ending.push(run.ended)
      }
      await Promise.all(ending)
    },
    async withdraw(number) {
      await Promise.all([...setups].filter(([, setup]) => setup.account === number).map(async ([projectRoot]) => {
        const run = runs.get(projectRoot)
        run?.cut.abort(new Error("Cloud agents are being removed."))
        await run?.ended
        if (setups.has(projectRoot)) await save(projectRoot, undefined)
      }))
    },
    forgetFailure(projectRoot) {
      if (runs.has(projectRoot) || !setups.has(projectRoot)) return
      void save(projectRoot, undefined).catch((error: unknown) => { log.warn("cloud agents setup was not recorded", { error: errorMessage(error) }) })
    },
    settled: async () => { await Promise.all([...runs.values()].map(({ ended }) => ended)) },
  }
}

/** The setups that an earlier process left. A file that this release cannot read stays as it is, and a new setup then
 *  says why it cannot start. */
function readSetups(store: SetupStore): Map<string, StoredSetup> {
  try {
    return new Map(store.read())
  } catch (error) {
    log.warn("the unattended setups could not be read", { error: errorMessage(error) })
    return new Map()
  }
}
