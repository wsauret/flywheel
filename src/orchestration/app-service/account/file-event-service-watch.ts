import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { coalesceRepeats } from "../../../infra/diagnostics/repeat-coalescer.js"
import type { OwnedCommandRunner } from "../../../infra/owned-command.js"
import type { NotificationEpisodeInput, NotificationOccurrence } from "../../../infra/substrate/events/notification-episode.js"
import { systemUpdateScheduler, type UpdateScheduler } from "../../update/update-check.js"

/** The first check waits until the service's start and first attaches are over. */
const FIRST_CHECK_DELAY_MS = 10_000
const CHECK_INTERVAL_MS = 3_600_000
/** While the warning stands, so that it clears soon after the person restarts the service. */
const RAISED_CHECK_INTERVAL_MS = 300_000
/** `top` answered in 0.9 to 2.4 seconds on a loaded Mac. */
const COMMAND_TIMEOUT_MS = 10_000
/** A healthy service holds about 6 MB; one that stopped delivering events held 41 GB. */
const LIMIT_MEBIBYTES = 1_024
/** Healthy checks run once an hour, so a daily window is what lets repeated failures count. */
const FAILURE_WINDOW_MS = 24 * CHECK_INTERVAL_MS

const MEBIBYTES: ReadonlyMap<string | undefined, number> = new Map([["K", 1 / 1_024], ["M", 1], ["G", 1_024]])

/** The last step is needed because a program's open watches do not reach the new service: an hour after a restart of the
 *  service, a running Flywheel had not registered with it again. */
const WARNING: NotificationOccurrence = {
  sourceId: "runtime:macos-file-event-service-memory",
  title: "macOS file watching needs a restart",
  message: "The macOS file-event service (fseventsd) uses too much memory, so apps can miss file changes and the disk can fill up with swap. To fix it, stop the service with the command below in a terminal. macOS starts it again by itself. Then use /restart in Flywheel, and restart other apps that still miss file changes. Command: sudo kill -9 $(pgrep -x fseventsd)",
  severity: "warning",
}

const log = Log.create({ service: "file-event-service-watch" })

type Notify = (episode: NotificationEpisodeInput) => void

interface FileEventServiceWatchPorts {
  readonly run: OwnedCommandRunner
  /** The notify seam of each project that is open now. A seam contains its own delivery failures. */
  readonly openProjects: () => Iterable<Notify>
  readonly platform?: NodeJS.Platform
  readonly setTimer?: UpdateScheduler["setTimer"]
}

/** The memory footprint of process `pid`, in mebibytes, from the last line of `top -stats pid,mem,time`, or undefined
 *  when that line is anything else. `top` marks growth or shrinkage with a last `+` or `-`. */
export function footprintMebibytes(output: string, pid: string): number | undefined {
  const row = /^\s*(\d+)\s+(\d+)([A-Z])[+-]?\s+[\d:.]+$/.exec(output.trimEnd().split("\n").at(-1) ?? "")
  const unit = MEBIBYTES.get(row?.[3])
  return row?.[1] === pid && unit !== undefined ? Number(row[2]) * unit : undefined
}

/** The account's one watch on the memory of the macOS file-event service, fseventsd (PI-INTERACTION-303). The condition
 *  belongs to the machine, and each project keeps its own notifications, so every open project hears each change, and
 *  a project that opens later hears the last finding. A check that learns nothing changes nothing. Off macOS the
 *  watch does nothing. */
export function createFileEventServiceWatch(ports: FileEventServiceWatchPorts) {
  const { run, openProjects, platform = process.platform, setTimer = systemUpdateScheduler.setTimer } = ports
  const disposal = new AbortController()
  let found: NotificationEpisodeInput | undefined
  let cancelTimer: (() => void) | undefined
  let checking: Promise<void> | undefined
  const failures = coalesceRepeats<void>({
    windowMs: FAILURE_WINDOW_MS,
    first: (reason) => { log.warn("the memory of the macOS file-event service could not be read", { reason }) },
    repeated: (reason, { count, windowMs }) => { log.warn("the memory of the macOS file-event service could not be read again", { reason, count, windowMs }) },
  })

  const output = async (command: readonly [string, ...string[]]): Promise<string> => {
    const result = await run(command, { timeoutMs: COMMAND_TIMEOUT_MS, signal: disposal.signal })
    if (result.timedOut) throw new Error(`${command[0]} timed out`)
    if (result.exitCode !== 0) throw new Error(`${command[0]} exited with ${result.exitCode}`)
    return result.stdout
  }

  /** `ps` reports resident memory, which stays small while the service's memory is in swap, so `top` reads it. */
  const readFootprint = async (): Promise<number> => {
    const pid = (await output(["/usr/bin/pgrep", "-x", "fseventsd"])).trim()
    if (!/^\d+$/.test(pid)) throw new Error("pgrep named no single process")
    const footprint = footprintMebibytes(await output(["/usr/bin/top", "-l", "1", "-pid", pid, "-stats", "pid,mem,time"]), pid)
    if (footprint === undefined) throw new Error("top reported no readable size")
    return footprint
  }

  const check = async (): Promise<void> => {
    try {
      const footprint = await readFootprint()
      if (disposal.signal.aborted) return
      failures.end()
      const type = footprint > LIMIT_MEBIBYTES ? "raise" : "resolve"
      if (found?.type === type) return
      // The first healthy finding still resolves what an earlier service raised, but it is no change to record.
      if (type === "raise" || found !== undefined) {
        log.info(type === "raise" ? "the macOS file-event service holds too much memory" : "the memory of the macOS file-event service is back to normal", { mebibytes: Math.round(footprint), limitMebibytes: LIMIT_MEBIBYTES })
      }
      found = type === "raise" ? { type, occurrence: WARNING } : { type, sourceId: WARNING.sourceId }
      for (const notify of openProjects()) notify(found)
    } catch (error) {
      if (!disposal.signal.aborted) failures.observe(errorMessage(error))
    }
  }

  const schedule = (delayMs: number): void => {
    cancelTimer = setTimer(() => {
      checking = check().then(() => { if (!disposal.signal.aborted) schedule(found?.type === "raise" ? RAISED_CHECK_INTERVAL_MS : CHECK_INTERVAL_MS) })
    }, delayMs)
  }

  return {
    /** Arms the first check. Called once, when the service admits projects. */
    start(): void {
      if (platform === "darwin" && !disposal.signal.aborted) schedule(FIRST_CHECK_DELAY_MS)
    },
    /** Tells a project that has just opened what the last check found. */
    projectOpened(notify: Notify): void {
      if (found !== undefined) notify(found)
    },
    /** Cancels the next check, ends a running one and joins it. Never rejects. */
    async dispose(): Promise<void> {
      disposal.abort()
      cancelTimer?.()
      await checking
      failures.end()
    },
  }
}
