import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { processLoginShellPath, type LoginShellPath } from "../../../infra/environment/login-shell-path.js"
import { moduleServiceHandle } from "../../../infra/definitions/modules/module-service.js"
import { ownedCommandRunner } from "../../../infra/owned-command.js"
import { isInterruptible } from "../../../protocol/client/work/session-controls.js"
import { githubStatusCursor, githubStatusProtocol, type GithubReading, type GithubStatusView } from "../../../protocol/modules/github-status.js"
import type { AccountProjectModuleServices } from "../../app-service/account/projects/account-module-services.js"
import type { ModuleServiceInstance } from "../../app-service/executor/execution/module-service-host.js"
import { projectSettings } from "../../config/schema/setting-definitions.js"
import { createBranchReader, type BranchAnswer, type BranchReader } from "./branch-reading.js"

const log = Log.create({ service: "github-status" })

/** How old a reading gets before it is read again for a person who is at its chat. */
const REFRESH_MS = 60_000

/** How many directories are read at once. Each read launches git and gh, and a
 *  person can have chats in many worktrees (ARCH-RUNTIME-087). */
const MAX_REQUESTS = 4

const READING_IDS: ReadonlySet<string> = new Set(githubStatusProtocol.header.map(({ id }) => id))

export interface GithubStatusService extends ModuleServiceInstance {
  /** The readings of the directories that clients hold, or null while no
   *  reading that needs GitHub is chosen or the module is off. */
  view(): GithubStatusView
}

export const githubStatusService = moduleServiceHandle<GithubStatusService>("github-status")

/** What the service knows about one directory on one branch. */
interface Place {
  readonly branch: string
  reading?: GithubReading
  /** The kind of the last answer, which a record states when it changes. */
  outcome?: string
  /** When the last request started. Absent before the first one, and after one that was stopped or never started. */
  askedAt?: number
  /** Present while a request runs. */
  asking?: AbortController
  /** A turn ended while a request ran, so its answer can be older than the turn's push. */
  again?: boolean
  timer?: ReturnType<typeof setTimeout>
}

export interface GithubStatusServiceOptions {
  readonly read?: BranchReader
  readonly loginShellPath?: Pick<LoginShellPath, "current" | "watch">
  readonly now?: () => number
  readonly refreshMs?: number
  /** A test passes its own, so that it counts only the timers of this service. */
  readonly clearTimer?: (timer: Place["timer"]) => void
}

/** Keeps the pull request and the checks of each branch that a client shows
 *  (PI-INTERACTION-234). It asks only while the person chose one of its
 *  readings in this project and a client is attached: once for each new directory or branch,
 *  when a turn in the directory ends, and each minute while a person is at a
 *  chat there. The requests grow with the directories, never with the chats
 *  or the clients, and a client's read of the view starts none. Only a few run
 *  at once, first where a person is. */
export function createGithubStatusService(
  services: Pick<AccountProjectModuleServices, "clientPlaces" | "config" | "directories" | "enabled" | "launcher" | "onFrontendEvent" | "onSelectionChanged" | "publish">,
  options: GithubStatusServiceOptions = {},
): GithubStatusService {
  const { loginShellPath = processLoginShellPath, now = Date.now, refreshMs = REFRESH_MS, clearTimer = clearTimeout } = options
  const read = options.read ?? createBranchReader({ run: ownedCommandRunner(services.launcher), loginShellPath: loginShellPath.current })
  // The directories that clients hold.
  const held = new Map<string, Place>()
  // The directories that clients held before, so that a client that comes back sees the reading at once.
  const released = new Map<string, Place>()
  // The held directories whose request waits for a free one of MAX_REQUESTS.
  const waiting = new Map<string, Place>()
  // The sessions with a running turn, so that its end is seen once.
  const working = new Set<string>()
  // The requests whose commands run, also those that were stopped and did not end yet.
  const requests = new Set<Promise<void>>()
  const stops: (() => void | Promise<void>)[] = []
  let running = false
  let published: GithubStatusView = null

  const chosen = () => services.enabled() && projectSettings(services.config.snapshot().config, services.directories.projectRoot).header.some((id) => READING_IDS.has(id))

  function view(): GithubStatusView {
    if (!running || !chosen()) return null
    const directories: { [directory: string]: { readonly branch: string; readonly reading: GithubReading } } = {}
    for (const [directory, { branch }] of Object.entries(services.clientPlaces().directories())) {
      const place = held.get(directory)
      if (place?.reading !== undefined && place.branch === branch) directories[directory] = { branch, reading: place.reading }
    }
    return { directories }
  }

  /** Most changes of where the clients look leave the view as it was, and then no client hears of it. */
  function publish(): void {
    const status = view()
    if (isDeepStrictEqual(status, published)) return
    published = status
    services.publish({ cursor: githubStatusCursor(), payload: { kind: "github_status.changed", status } })
  }

  /** The directories of the chats that a person is at. */
  function attended(): ReadonlySet<string | undefined> {
    const clients = services.clientPlaces()
    return new Set([...clients.present()].map(clients.directoryOf))
  }

  /** Ends the place's request and timer. Its reading stays for the next hold. */
  function letGo(directory: string, place: Place): void {
    clearTimer(place.timer)
    place.asking?.abort()
    if (waiting.delete(directory) || place.asking !== undefined) delete place.askedAt
    delete place.asking
    place.again = false
    held.delete(directory)
    released.set(directory, place)
  }

  /** Brings the held places in line with what the clients hold, and asks for each one that is due. */
  function reconcile(): void {
    if (!running) return
    const clients = services.clientPlaces()
    const current = new Map(chosen() && clients.attached() ? Object.entries(clients.directories()) : [])
    for (const [directory, place] of held) {
      if (current.get(directory)?.branch !== place.branch) letGo(directory, place)
    }
    const people = attended()
    for (const [directory, { branch }] of current) {
      const earlier = held.get(directory)
      // Another branch has its own reading, so the earlier one goes at once.
      const kept = earlier ?? released.get(directory)
      released.delete(directory)
      if (branch === undefined) continue
      const place = kept?.branch === branch ? kept : { branch }
      held.set(directory, place)
      clearTimer(place.timer)
      if (earlier === undefined || people.has(directory)) plan(directory, place, people.has(directory))
    }
    startWaiting()
    publish()
  }

  /** Lets the place wait for a request when its reading is old, and else, while a person is there, until it is. */
  function plan(directory: string, place: Place, isAttended: boolean): void {
    if (place.asking !== undefined) return
    const wait = place.askedAt === undefined ? 0 : place.askedAt + refreshMs - now()
    if (wait <= 0) waiting.set(directory, place)
    else if (isAttended) {
      place.timer = setTimeout(() => {
        waiting.set(directory, place)
        startWaiting()
      }, wait)
      place.timer.unref()
    }
  }

  /** Starts as many waiting requests as may run, first where a person is. */
  function startWaiting(): void {
    while (waiting.size > 0 && requests.size < MAX_REQUESTS) {
      const people = attended()
      const next = [...people].find((directory) => directory !== undefined && waiting.has(directory)) ?? waiting.keys().next().value
      const place = next === undefined ? undefined : waiting.get(next)
      if (next === undefined || place === undefined) return
      waiting.delete(next)
      ask(next, place)
    }
  }

  function ask(directory: string, place: Place): void {
    clearTimer(place.timer)
    const asking = new AbortController()
    const startedAt = now()
    place.asking = asking
    place.askedAt = startedAt
    const request = read(directory, place.branch, asking.signal)
      .catch((error: unknown): BranchAnswer => {
        if (!asking.signal.aborted) log.debug("github request did not run", { error: errorMessage(error) })
        return { reading: { kind: "empty", reason: "failed" } }
      })
      .then((answer) => {
        // The place was let go, or its branch changed, while the request ran.
        if (place.asking !== asking) return
        delete place.asking
        if (accept(directory, place, answer, now() - startedAt)) publish()
        if (place.again === true) waiting.set(directory, place)
        else if (attended().has(directory)) plan(directory, place, true)
        place.again = false
      })
      .finally(() => {
        requests.delete(request)
        startWaiting()
      })
    requests.add(request)
  }

  /** Records the answer, and returns whether it changed the reading. */
  function accept(directory: string, place: Place, { reading, exitCode, timedOut }: BranchAnswer, durationMs: number): boolean {
    const outcome = reading.kind === "commit" ? "answered" : reading.reason
    const record = { directory: createHash("sha256").update(directory).digest("hex").slice(0, 12), outcome, durationMs, exitCode, timedOut }
    if (outcome === place.outcome) log.debug("github reading refreshed", record)
    else log.info("github reading changed its outcome", { ...record, previous: place.outcome })
    place.outcome = outcome
    // A failed refresh says nothing about the commit, so what GitHub answered before stays.
    const failed = outcome === "gh-missing" || outcome === "signed-out" || outcome === "failed"
    if ((failed && place.reading?.kind === "commit") || isDeepStrictEqual(place.reading, reading)) return false
    place.reading = reading
    return true
  }

  /** Asks again as soon as a request may start, or right after the one that runs. */
  function refresh(directory: string | undefined): void {
    const place = directory === undefined ? undefined : held.get(directory)
    if (directory === undefined || place === undefined) return
    if (place.asking !== undefined) place.again = true
    else waiting.set(directory, place)
    startWaiting()
  }

  return {
    view,
    start() {
      running = true
      stops.push(
        services.clientPlaces().subscribe(reconcile),
        services.config.subscribe("projects", reconcile),
        services.onSelectionChanged(reconcile),
        services.onFrontendEvent((event) => {
          if (event.type !== "patch") return
          const { cursor, payload } = event.patch
          if (cursor.scope !== "session" || (payload.kind !== "status.updated" && payload.kind !== "status.removed")) return
          if (payload.kind === "status.updated" && isInterruptible(payload.status)) working.add(cursor.sessionId)
          else if (working.delete(cursor.sessionId)) refresh(services.clientPlaces().directoryOf(cursor.sessionId))
        }),
        // The service can start before the login shell's PATH is known, and find no gh until then.
        loginShellPath.watch(() => { for (const [directory, place] of held) if (place.outcome === "gh-missing") refresh(directory) }),
      )
      reconcile()
    },
    async dispose() {
      running = false
      for (const [directory, place] of held) letGo(directory, place)
      await Promise.all(stops.map((stop) => stop()))
      await Promise.all(requests)
    },
  }
}
