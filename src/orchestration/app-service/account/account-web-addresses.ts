import type { ServeLane } from "../../../infra/platform/cli-subprocess.js"
import { entryName, type ProjectId } from "../../../infra/projects/project-records.js"
import { releaseBlocksWake, type AccountProjectRegistry, type AccountReleaseStore, type ProjectReleaseStore } from "./account-project-registry.js"
import type { AccountService, ProjectSlot } from "./account-service.js"
import type { ProjectReading, ProjectStates } from "./known/project-states.js"
import { projectOpenFailure } from "../project-state/project-state-errors.js"
import type { ControlUiAssets, ControlUiAssetState } from "./web-serving/control-ui-assets.js"
import { startAccountHub, type AccountHubOptions, type AccountHubProject, type Hub } from "./web-serving/hub.js"
import type { AccountFeed } from "./connections/account-feed.js"
import { createBrowserSessions } from "./web-serving/browser-sessions.js"
import { createHubKey } from "./web-serving/hub-key.js"
import { keepProjectAddresses, type ProjectAddressReading } from "./web-serving/project-addresses.js"

/** Whether an open project's browser endpoint serves, and at which link. */
export type ProjectBrowserState =
  | { readonly kind: "ready"; readonly link: string }
  | { readonly kind: "failed"; readonly error: string }

/** What the account's browser addresses read of one open project. */
interface BrowserProject {
  readonly browserState: ProjectBrowserState | undefined
  readonly openBrowser: () => Promise<string>
  readonly holdClient: () => () => void
  readonly dispose: () => Promise<void>
}

/** Why the project's last open failed, or nothing when its state no longer
 *  shows that failure, as once the process that refused the open is gone. */
function shownFailure(state: ProjectReading["state"] | undefined, slot: ProjectSlot<unknown> | undefined): string | undefined {
  return slot?.state === "failed" && state?.kind !== "asleep" ? projectOpenFailure(slot.error) : undefined
}

/** The hub's reading of one known project: its state, and what only a browser
 *  needs. A project that another process has open reads as asleep until an
 *  open of it was refused. An open composition still reads as starting until the web client its link serves can be served: the hub
 *  redirects to that link, and a redirect before the client's files are
 *  located or built lands on the placeholder page instead of the client. */
function hubProject(
  known: ProjectReading,
  slot: ProjectSlot<Pick<BrowserProject, "browserState">> | undefined,
  assets: ControlUiAssetState,
  released: boolean,
): AccountHubProject {
  const project = { id: known.id, label: known.label, projectRoot: known.projectRoot, ...(released ? { released } : {}) }
  const failure = shownFailure(known.state, slot)
  if (failure !== undefined) return { ...project, state: "failed", error: failure }
  if (slot?.state !== "open") return { ...project, state: known.state.kind === "starting" || known.state.kind === "closing" ? known.state.kind : "asleep" }
  const browser = slot.runtime.browserState
  if (browser?.kind === "failed") return { ...project, state: "unavailable", error: browser.error }
  if (assets.kind === "failed") return { ...project, state: "unavailable", error: assets.error }
  if (browser === undefined) return { ...project, state: "starting" }
  if (assets.kind === "preparing") return { ...project, state: "starting" }
  return { ...project, state: "open", link: browser.link }
}

/** A project's own address reads its slot: a slot that holds a runtime owns
 *  the address or is about to, and only a project that holds nothing leaves
 *  the address free for the service to answer at. */
function addressReading(state: ProjectReading["state"] | undefined, slot: ProjectSlot<unknown> | undefined, released: boolean): ProjectAddressReading {
  if (slot !== undefined && (slot.state !== "failed" || slot.runtime !== undefined)) return { kind: "held" }
  if (released) return { kind: "released" }
  const error = shownFailure(state, slot)
  return error === undefined ? { kind: "asleep" } : { kind: "failed", error }
}

export interface AccountWebAddressOptions<Runtime extends BrowserProject> {
  readonly lane: ServeLane
  /** The file that keeps the hub's browser key. */
  readonly hubKeyPath: string
  readonly service: AccountService<Runtime>
  readonly registry: Pick<AccountProjectRegistry, "list" | "read" | "watch"> & Partial<AccountReleaseStore>
  readonly known: Pick<ProjectStates, "list" | "read" | "forget" | "setProjectColor">
  readonly assets: Pick<ControlUiAssets, "prepare" | "openable">
  readonly serveWeb?: AccountFeed["serveWeb"]
  readonly projectOffers?: AccountHubOptions["projectOffers"]
  readonly startHub?: (options: AccountHubOptions) => Hub
}

export interface AccountWebAddresses {
  /** Answers a project listener after its token, origin and lane checks. */
  readonly accountResponse: (id: ProjectId, request: Request, origin: string) => Promise<Response>
  /** A link to the hub that lets one browser in once, for the web command to
   *  open (ARCH-PROTOCOL-083). Rejects when the hub's key cannot be kept. */
  readonly hubLink: () => Promise<string>
  /** Lets go of a project's own address: for its endpoint, which binds it
   *  next, or for a project that a person removed. */
  readonly release: (id: ProjectId) => void
  /** Lets go of every address at once, so a successor can bind them. */
  readonly stop: () => void
}

/** Every browser address the account service answers at: the lane's fixed
 *  hub, which lists the known projects (PI-LOCAL-005), and each known
 *  project's own address while that project is not open (PI-LOCAL-002). */
export function startAccountWebAddresses<Runtime extends BrowserProject>(options: AccountWebAddressOptions<Runtime>): AccountWebAddresses {
  const { service, registry, known, assets } = options
  const key = createHubKey(options.hubKeyPath)
  // The hub starts first, because a project's address links to the origin
  // the hub bound.
  const hubOptions: AccountHubOptions = {
    lane: options.lane,
    key,
    projectOffers: options.projectOffers, assets,
    listProjects: async () => known.list().map((project) => hubProject(project, service.project(project.id), assets.prepare(), service.released(project.id))),
    openProject: async (named, explicitOpen) => {
      const project = registry.read(entryName(named))
      if (!project) throw new Error("Project is not registered")
      const runtime = await service.open(project.id, explicitOpen ? "explicit open" : "browser")
      const release = runtime.holdClient()
      try {
        const link = await runtime.openBrowser()
        await assets.openable()
        return link
      } finally {
        release()
      }
    },
    forgetProject: async (id) => known.forget(id),
  }
  const sessions = options.serveWeb && createBrowserSessions(options.lane, key, hubOptions.openProject, hubOptions.forgetProject, options.serveWeb, known.setProjectColor, options.projectOffers)
  const hub = (options.startHub ?? startAccountHub)({ ...hubOptions, handoff: sessions?.handoff })
  // Only older pages omit their lane. The other service owns its release
  // record, so only a fresh read can tell whether this is a stale redial.
  let otherReleases: ProjectReleaseStore | undefined
  const addresses = keepProjectAddresses({
    lane: options.lane,
    releasedElsewhere(id) {
      otherReleases ??= registry.projectReleases?.(options.lane === "dev" ? "installed" : "dev")
      return releaseBlocksWake(otherReleases?.read(id, true))
    },
    list: registry.list,
    read: registry.read,
    reading: (id) => addressReading(known.read(id)?.state, service.project(id), service.released(id)),
    watch: (listener) => {
      const stops = [
        service.watch((id) => { listener(id) }),
        // Another lane's service lists a project as it opens it, just before its endpoint binds this address.
        registry.watch((id) => { if (known.read(id)?.state.kind !== "held") listener(id) }),
      ]
      return () => { for (const stop of stops) stop() }
    },
    // The open records its own failure, which the address then reads.
    wake: (id) => { void service.open(id, "browser").catch(() => {}) },
    hubOrigin: hub.origin,
  })
  return {
    accountResponse: sessions?.accountResponse ?? (async () => new Response(null, { status: 403 })),
    hubLink: async () => `${hub.origin}/#code=${await key.mintCode()}`,
    release: addresses.release,
    stop: () => {
      hub.stop()
      addresses.stop()
    },
  }
}
