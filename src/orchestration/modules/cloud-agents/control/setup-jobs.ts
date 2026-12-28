import { randomUUID } from "node:crypto"
import { setImmediate } from "node:timers/promises"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { awaitWithAbortSignal } from "../../../../infra/timing/abort.js"
import { CLOUD_AGENTS_SETUP_BUILDS, type CloudAgentsImage, type CloudAgentsProblem, type CloudAgentsView } from "../../../../protocol/modules/cloud-agents.js"
import { sameDestination, type CloudAgentsProject } from "../config.js"
import type { ImageArchive } from "../image/image-build.js"
import type { AccountChoice, CloudMachinesAccountService } from "./account-service.js"
import type { PrepareImage } from "./ports.js"
import { problemOf } from "./problems.js"
import type { ScriptAnswer, ScriptRequest } from "../setup/script-request.js"
import type { AccessStore } from "./access-store.js"
import type { SetupStore, StoredSetup } from "./setup-store.js"

const log = Log.create({ service: "cloud-agents" })

type SetupView = NonNullable<CloudAgentsView["setup"]>
/** How a setup ended. `withdrawn` is one whose project was removed from AWS or moved to another account meanwhile. */
type Outcome = { readonly kind: "ready" | "unchanged" | "withdrawn" } | { readonly kind: "failed"; readonly problem: CloudAgentsProblem; readonly hasLog: boolean }
interface Run {
  setup: StoredSetup
  checking: boolean
  state: Exclude<SetupView["state"], "failed">
  readonly cut: AbortController
  readonly ended: Promise<void>
}

const failed = (problem: CloudAgentsProblem, hasLog = false): Outcome => ({ kind: "failed", problem, hasLog })

/** Asks the project's executor for the setup script. */
export type WriteScript = (addressName: string, request: ScriptRequest, signal: AbortSignal) => Promise<ScriptAnswer>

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
  view(addressName: string): SetupView | undefined
  /** The part of a setup that sets up the AWS account: since when it runs, or why it failed. */
  accountWork(addressName: string): { readonly startedAt: number; readonly failure?: { readonly at: number; readonly problem: CloudAgentsProblem } } | undefined
  running(addressName?: string): boolean
  /** Passive checks yield to explicit work. Refreshes can wait for the result. */
  checking(addressName: string): Promise<void> | undefined
  interruptCheck(addressName: string): void
  /** Starts the one setup of the project. The caller made sure that none runs and that no build does. */
  start(addressName: string, confirmed: ConfirmedSetup, ensureImage?: boolean): void
  /** Joins pending work and never retries a failed setup. Only a project following this default can start. */
  openProject(addressName: string, destination: Pick<ConfirmedSetup, "account" | "region">): void
  /** Checks guidance for an active project without packing it or starting a build unless the script changes. */
  check(addressName: string, project: CloudAgentsProject): void
  /** Cancels only the automatic setups whose authority the person withdrew. */
  withdrawInactive(): Promise<void>
  /** Ends each setup in the AWS account, waits for their ends, and forgets them. It waits for no other work in the
   *  account. */
  withdraw(account: string): Promise<void>
  /** Forgets why the last setup failed, because newer work replaces it. */
  forgetFailure(addressName: string): void
  /** Settles once no setup takes a further step, after `signal` aborted. */
  settled(): Promise<void>
}

/** Owns the unattended setups (ARCH-RUNTIME-107). Each one sets up the AWS account when the person chose one, builds the
 *  image from the script that the model checked, and lets it correct one that made a build fail. Only
 *  a confirmation of the person starts one, and each start allows `CLOUD_AGENTS_SETUP_BUILDS` builds. The confirmation is
 *  on the disk before anything else happens, so a setup that an exit of Flywheel cut goes on where it was. */
export function createSetupJobs({ store, account, prepareImage, setUpAccount, build, image, writeScript, access, changed, now, signal }: {
  readonly store: SetupStore
  readonly account: Pick<CloudMachinesAccountService, "project" | "image" | "followBuild" | "automatic" | "enroll">
  readonly prepareImage: PrepareImage
  /** Sets up the AWS account for the project, also after an earlier run of the same got part of the way. Answers why it
   *  could not. */
  readonly setUpAccount: (addressName: string, choice: AccountChoice & { readonly confirmedAccount: string; readonly environmentFiles: readonly string[]; readonly automatic?: true; readonly signal: AbortSignal }) => Promise<CloudAgentsProblem | undefined>
  /** Builds the image once and settles at its end, whose result `image` tells. */
  readonly build: (addressName: string, build: SetupBuild) => Promise<void>
  readonly image: (addressName: string) => CloudAgentsImage | null
  readonly writeScript: WriteScript
  readonly access: Pick<AccessStore, "read" | "assess">
  readonly changed: () => void
  readonly now: () => number
  /** Ends every setup when Flywheel stops. Their records stay. */
  readonly signal: AbortSignal
}): SetupJobs {
  const setups = readSetups(store)
  const runs = new Map<string, Run>()

  async function save(addressName: string, setup: StoredSetup | undefined): Promise<void> {
    if (setup === undefined) setups.delete(addressName)
    else setups.set(addressName, setup)
    await store.write(addressName, setup)
  }

  /** An unconfigured project can join the current default only after its files prove it is supported. */
  function follows(project: CloudAgentsProject | undefined, destination: Pick<ConfirmedSetup, "account" | "region">): boolean {
    const current = account.automatic()
    if (current?.account !== destination.account || current.region !== destination.region) return false
    return project === undefined || (project.inherited === true && project.agents === "cloud-machines" && project.account === destination.account && project.region === destination.region)
  }

  /** A log says something about the script only when that script made it. */
  function failureFor(addressName: string, script: string): ScriptRequest["failedBuild"] {
    const failure = account.image(addressName)?.failure
    if (failure?.log === undefined || failure.inputs?.setupScript !== script) return undefined
    const { setupScript, privateFiles } = failure.inputs
    return { setupScript, ...(privateFiles === undefined ? {} : { privateFiles }), reason: failure.reason, log: failure.log }
  }

  async function work(addressName: string, run: Run, ensureImage: boolean): Promise<Outcome> {
    const { setup: { profile, automatic, ...started }, checking } = run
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
    let enrolling = started.inherited && started.builds === 0 && account.project(addressName) === undefined
    const stays = (): boolean => {
      ends.throwIfAborted()
      const project = account.project(addressName)
      if (started.guidance !== undefined && project?.agents !== "cloud-machines") return false
      if (started.inherited) return (enrolling || project !== undefined) && follows(project, started)
      return project?.account === number && project.region === region
    }
    const assess = async (request: ScriptRequest): Promise<ScriptAnswer> => {
      const answer = await unlessCut(writeScript(addressName, { assess: true, ...request }, ends))
      if (answer.kind === "written" && run.checking && stays()) {
        // A restart must find the build duty before it can find the new access digest.
        run.checking = false
        await save(addressName, run.setup)
        changed()
      }
      if ((answer.kind === "kept" || answer.kind === "written") && answer.assessment && stays()) {
        await access.assess(addressName, { account: number, region }, answer.assessment)
        changed()
      }
      return answer
    }
    /** How the build `name` ended the setup, or undefined for one that failed with a log, which a correction can follow. */
    const endOf = (name: string): Outcome | undefined => {
      const { active, failure } = account.image(addressName) ?? {}
      if (active?.attempt === name) return { kind: "ready" }
      // Only the log of a build shows what a script did. Every other end needs a person.
      if (failure?.attempt === name && failure.log !== undefined) return undefined
      const { at: _, hasLog: __, ...problem } = image(addressName)?.failure ?? { at: 0, hasLog: false, message: "The machine image could not be built." }
      return failed(problem)
    }

    ends.throwIfAborted()
    if (profile !== undefined) {
      const problem = await unlessCut(setUpAccount(addressName, { profile, region, confirmedAccount: number, environmentFiles, signal: ends, ...(automatic ? { automatic } : {}) }))
      if (problem !== undefined) return failed(problem)
      run.setup = started
      await save(addressName, started)
      changed()
    }
    if (!stays()) return { kind: "withdrawn" }
    // An earlier process of Flywheel started this build, or the account's repair lets Flywheel follow it again.
    if (account.image(addressName)?.state === "building") {
      show("building")
      await unlessCut(account.followBuild(addressName, ends))
    }
    /** An exit of Flywheel kept the last counted build from AWS. It is done again and not counted twice. */
    let again = false
    if (attempt !== undefined) {
      const { active, failure } = account.image(addressName) ?? {}
      again = active?.attempt !== attempt && (failure?.attempt !== attempt || failure.interrupted === true)
      const end = again ? undefined : endOf(attempt)
      if (end !== undefined) return end
    }
    async function assessBeforeCapture(): Promise<Outcome | { kind: "capture"; assessed: boolean }> {
      if (checking) {
        await setImmediate()
        if (!stays()) return { kind: "withdrawn" }
        const identity = await unlessCut(writeScript(addressName, { inspect: true }, ends))
        if (!stays()) return { kind: "withdrawn" }
        if (identity.kind !== "guidance") throw new Error("The project did not report its guidance revision.")
        const previous = setups.get(addressName)
        if (identity.digest === previous?.guidance && sameDestination(started, previous)) return { kind: "unchanged" }
        run.setup = { ...started, guidance: identity.digest }
        const digest = access.read(addressName, { account: number, region })?.digest
        if (digest === identity.digest) return { kind: "ready" }
        const answer = await assess(digest === undefined ? {} : { knownDigest: digest })
        if (!stays()) return { kind: "withdrawn" }
        if (answer.kind === "blocked") return failed({ message: answer.reason })
        if (answer.kind !== "written") return { kind: "ready" }
        return { kind: "capture", assessed: true }
      }
      const resumed = typeof started.guidance === "string" && builds === 0
      if (!enrolling && !resumed && builds === 0 && account.image(addressName)?.failure?.log === undefined) {
        // The executor checks eligibility and reads the script. Capture only the files we will build.
        const answer = await assess({})
        if (answer.kind === "blocked") return failed({ message: answer.reason })
        if ((profile !== undefined || ensureImage) && image(addressName)?.state === "ready" && answer.kind === "kept") return { kind: "ready" }
        return { kind: "capture", assessed: true }
      }
      return { kind: "capture", assessed: resumed }
    }

    const initial = await assessBeforeCapture()
    if (initial.kind !== "capture") return initial
    let { assessed } = initial
    /** No model can get the log of the last build, so only another build can say what the script did. */
    let outdated = false
    for (;;) {
      if (!stays()) return { kind: "withdrawn" }
      const prepared = await prepareImage(addressName, environmentFiles, ends)
      if (prepared.kind === "refused") return enrolling ? { kind: "withdrawn" } : failed({ message: prepared.reason })
      await using reading = new AsyncDisposableStack()
      reading.use(prepared)
      if (enrolling) {
        if (!stays() || !await unlessCut(account.enroll(addressName, { account: number, region }))) return { kind: "withdrawn" }
        enrolling = false
      }
      const failedBuild = !assessed && prepared.setupScript ? failureFor(addressName, (await prepared.inputs()).setupScript) : undefined
      if (!stays()) return { kind: "withdrawn" }
      if (failedBuild !== undefined && builds >= CLOUD_AGENTS_SETUP_BUILDS) {
        return failed({ message: `The machine image still fails after ${CLOUD_AGENTS_SETUP_BUILDS} builds. ${failedBuild.reason}`, advice: "Correct .agents/setup by hand, or try again for more builds." }, true)
      }
      if (!prepared.setupScript || (!assessed && !outdated && (failedBuild !== undefined || builds === 0))) {
        if (assessed) return failed({ message: "The setup script did not stay in the project, so there is nothing to build from.", advice: "Check .agents/setup, then try again." })
        // The model takes minutes, and the project is read again after it.
        await reading.disposeAsync()
        show(failedBuild === undefined ? "preparing" : "repairing")
        if (!stays()) return { kind: "withdrawn" }
        let answer: ScriptAnswer
        try {
          answer = await assess(failedBuild === undefined ? {} : { failedBuild })
          if (answer.kind === "outdated" && builds === 0 && stays()) {
            show("preparing")
            answer = await assess({})
          }
        } catch (error) {
          ends.throwIfAborted()
          return failed(problemOf(error), failedBuild !== undefined)
        }
        if (answer.kind === "blocked") return failed({ message: answer.reason }, failedBuild !== undefined)
        if (answer.kind === "outdated") {
          log.info("cloud agents setup builds again, because the failed build had other private files", { builds })
          outdated = true
        } else {
          if ((profile !== undefined || ensureImage) && image(addressName)?.state === "ready" && answer.kind === "kept") return { kind: "ready" }
          assessed = true
        }
        continue
      }
      assessed = false
      outdated = false
      if (!again) {
        if (builds >= CLOUD_AGENTS_SETUP_BUILDS) return failed({ message: `Setup used its ${CLOUD_AGENTS_SETUP_BUILDS} builds.`, advice: "Try again for more builds." })
        builds += 1
      }
      again = false
      attempt = randomUUID()
      await save(addressName, { ...run.setup, builds, attempt })
      // The count of builds changed, also when the state did not.
      run.state = "building"
      changed()
      if (!stays()) return { kind: "withdrawn" }
      // The archive holds the script that was checked above, whatever happens to the file meanwhile.
      const files = reading.move()
      await unlessCut(build(addressName, {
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

  function begin(addressName: string, setup: StoredSetup, { checking = false, ensureImage = false } = {}): void {
    const { promise: ended, resolve } = Promise.withResolvers<void>()
    const run: Run = { setup, checking, state: setup.builds === 0 ? "preparing" : "building", cut: new AbortController(), ended }
    runs.set(addressName, run)
    if (!checking) {
      setups.set(addressName, setup)
      changed()
    }
    void (async () => {
      let outcome: Outcome
      try {
        if (!checking) await store.write(addressName, setup)
        outcome = await work(addressName, run, ensureImage)
      } catch (error) {
        // The record of a setup that a stop cut stays, and the next start goes on from it.
        if (signal.aborted) return
        // An inspection failure cannot replace the revision that already failed a model call.
        if (run.setup.guidance === null && setups.has(addressName)) return
        outcome = run.cut.signal.aborted ? { kind: "withdrawn" } : failed(problemOf(error))
      }
      if (outcome.kind === "unchanged" || runs.get(addressName) !== run) return
      if (run.checking && outcome.kind !== "failed" && !setups.has(addressName)) return
      const last = run.checking ? run.setup : setups.get(addressName) ?? setup
      log.info("cloud agents setup ended", { outcome: outcome.kind, accountReady: last.profile === undefined, builds: last.builds, durationMs: now() - setup.startedAt })
      const record = outcome.kind === "failed" ? { ...last, failure: { at: now(), problem: outcome.problem, hasLog: outcome.hasLog } } : undefined
      await save(addressName, record).catch((error: unknown) => { log.warn("cloud agents setup was not recorded", { error: errorMessage(error) }) })
    })().finally(() => {
      if (runs.get(addressName) === run) runs.delete(addressName)
      resolve()
      if (!checking || run.state !== "preparing" || setups.has(addressName)) changed()
    })
  }

  for (const [addressName, setup] of setups) if (setup.failure === undefined) {
    log.info("cloud agents setup goes on after a restart", { accountReady: setup.profile === undefined, builds: setup.builds })
    begin(addressName, setup)
  }

  return {
    view(addressName) {
      const setup = setups.get(addressName)
      const run = runs.get(addressName)
      if (setup === undefined || setup.profile !== undefined) return undefined
      const { startedAt, builds, failure } = setup
      if (run !== undefined && !run.checking) return { state: run.state, startedAt, builds }
      const project = account.project(addressName)
      if (project === undefined) {
        if (!setup.inherited || !follows(project, setup)) return undefined
      } else if (project.account !== setup.account || project.region !== setup.region) return undefined
      return failure && { state: "failed", startedAt, builds, problem: failure.problem, hasLog: failure.hasLog }
    },
    accountWork(addressName) {
      const setup = setups.get(addressName)
      if (setup?.profile === undefined) return undefined
      const { startedAt, failure } = setup
      return { startedAt, ...(failure === undefined ? {} : { failure: { at: failure.at, problem: failure.problem } }) }
    },
    running: (addressName) => addressName === undefined ? runs.size > 0 : runs.has(addressName),
    checking(addressName) {
      const run = runs.get(addressName)
      return run?.checking ? run.ended : undefined
    },
    interruptCheck(addressName) {
      const run = runs.get(addressName)
      if (run?.checking) run.cut.abort(new Error("Explicit setup replaced the guidance check."))
    },
    start(addressName, confirmed, ensureImage = false) {
      this.interruptCheck(addressName)
      log.info("cloud agents setup started", { region: confirmed.region, setsUpAccount: confirmed.profile !== undefined, inherited: confirmed.inherited === true })
      begin(addressName, { ...confirmed, startedAt: now(), builds: 0 }, { ensureImage })
    },
    openProject(addressName, { account: number, region }) {
      const project = account.project(addressName)
      if (setups.has(addressName) || !follows(project, { account: number, region })) return
      this.start(addressName, { account: number, region, inherited: true, environmentFiles: project?.environment_files ?? [] })
    },
    check(addressName, project) {
      const previous = setups.get(addressName)
      if (runs.has(addressName) || (previous && previous.guidance === undefined)) return
      const { account: number, region, inherited, environment_files: environmentFiles } = project
      begin(addressName, { account: number, region, environmentFiles, ...(inherited ? { inherited } : {}), guidance: null, builds: 0, startedAt: now() }, { checking: true })
    },
    async withdrawInactive() {
      const ending: Promise<void>[] = []
      for (const [root, run] of runs) {
        const project = account.project(root)
        if (run.setup.inherited ? follows(project, run.setup) : run.setup.guidance === undefined || project?.agents === "cloud-machines") continue
        run.cut.abort(new Error("Automatic setup is off for this project."))
        ending.push(run.ended)
      }
      await Promise.all(ending)
    },
    async withdraw(number) {
      const pending = new Map(setups)
      for (const [root, run] of runs) if (run.checking) pending.set(root, run.setup)
      await Promise.all([...pending].filter(([, setup]) => setup.account === number).map(async ([addressName]) => {
        const run = runs.get(addressName)
        run?.cut.abort(new Error("Cloud agents are being removed."))
        await run?.ended
        if (setups.has(addressName)) await save(addressName, undefined)
      }))
    },
    forgetFailure(addressName) {
      if (runs.has(addressName) || !setups.has(addressName)) return
      void save(addressName, undefined).catch((error: unknown) => { log.warn("cloud agents setup was not recorded", { error: errorMessage(error) }) })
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
