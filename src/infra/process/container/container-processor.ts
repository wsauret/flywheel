import * as fs from "node:fs"

import { windowsContainerName } from "./windows-launch-names.js"
import { bunContainerProbe, type ContainerProbe, type ContainerRef } from "./process-container.js"
import { windowsJobApi, type WindowsJob, type WindowsJobApi } from "./windows-job-object.js"
import { parseProcStat } from "../kernel/linux-procfs.js"
import { windowsProcessApi, type WindowsProcessApi } from "../kernel/windows-process-api.js"

/** A container stops for good only once every member has stopped. A member can
 *  start a child between the listing and its own stop, so the listing repeats
 *  until it finds no member it has not stopped, within this many passes. */
const HOLD_PASSES = 4

/** What the kernel answers about one container at one instant. */
export interface ProcessorReading {
  /** The container's threads that are ready to run right now: running, or
   *  waiting for a processor. */
  readonly threads: number
  /** The processor time the container has used since it started, in
   *  seconds. It keeps the time of each member that ended, when another
   *  member collected it on macOS and Linux, and always on Windows. */
  readonly seconds: number
}

/** Processor readings and holds for owned command containers (ARCH-TOOLS-051).
 *
 *  A container is a process group led by its command supervisor on macOS and
 *  Linux, and a job object on Windows. A reading states two things, because
 *  neither serves alone. Ready threads are the container's demand: processor
 *  time cannot be, because on a saturated machine it measures a container's
 *  share, and the shares of every container add up to the machine whatever
 *  they ask for. Processor time is the proof that a container works: ready
 *  threads cannot be, because on a saturated machine a thread that rarely
 *  has work still reads as ready while it waits for a processor. A hold
 *  leaves the supervisor running so that it can still answer its owner, end
 *  the container, and enforce the command's deadline. */
export interface ContainerProcessor {
  /** One reading of each given container. A container the kernel did not
   *  answer for is absent. */
  measure(containers: readonly ContainerRef[]): ReadonlyMap<string, ProcessorReading>
  /** Stops every member of each container except the supervisor, and answers
   *  the tokens of the containers that are held. A container is not held when
   *  its members could not be listed or stopped, or kept starting new ones,
   *  and whatever was stopped of it is resumed again. On Linux, the holds that
   *  follow a reading start from that reading's listing and list `/proc` once
   *  more for all of them, so a child that a member starts at the instant of
   *  its own stop can run on until the container's next turn. */
  hold(containers: readonly ContainerRef[]): ReadonlySet<string>
  /** Resumes every member this reader stopped, or every member except the
   *  supervisor when this reader stopped none, which also undoes a hold that
   *  an earlier reader left behind. */
  release(container: ContainerRef): void
}

/** The members of each container, the supervisor included, by token. A
 *  container whose listing did not answer is absent. */
type MemberListing = ReadonlyMap<string, readonly number[]>

/** What one platform answers for containers. */
export interface ProcessorPlatform {
  /** One reading. It carries its `listing` where one listing reads every
   *  process of the machine, whatever it is asked for, so that the holds that
   *  follow the reading need no second one to start from. */
  measure(containers: readonly ContainerRef[]): { readonly readings: ReadonlyMap<string, ProcessorReading>; readonly listing?: MemberListing }
  members(containers: readonly ContainerRef[]): MemberListing
  /** False when the member could not be stopped. */
  stop(container: ContainerRef, pid: number): boolean
  /** Resumes `stopped`, the members this reader stopped in `container`. */
  resume(container: ContainerRef, stopped: readonly number[]): void
}

export function containerProcessor(platform: ProcessorPlatform | undefined = hostProcessorPlatform()): ContainerProcessor {
  const stopped = new Map<string, number[]>()
  let listing: MemberListing | undefined
  return {
    measure(containers) {
      const reading = platform?.measure(containers)
      listing = reading?.listing
      return reading?.readings ?? new Map()
    },
    hold(containers) {
      const held = new Set<string>()
      if (platform === undefined) return held
      // One listing that reads every process of the machine is too costly to
      // repeat until nothing is new, so its second pass is the last one.
      const passes = listing === undefined ? HOLD_PASSES : 2
      let open: { readonly container: ContainerRef; readonly done: number[] }[] = containers.map((container) => ({ container, done: [] }))
      for (let pass = 1; pass <= passes && open.length > 0; pass += 1) {
        const members = (pass === 1 ? listing : undefined) ?? platform.members(open.map(({ container }) => container))
        const again: typeof open = []
        for (const { container, done } of open) {
          const fresh = members.get(container.token)?.filter((pid) => pid !== container.pid && !done.includes(pid))
          // A member that cannot be stopped, such as one that changed its
          // user, keeps running, so the container is not held at all.
          const allStopped = fresh?.every((pid) => {
            const stops = platform.stop(container, pid)
            if (stops) done.push(pid)
            return stops
          }) ?? false
          if (allStopped && (fresh?.length === 0 || (pass === passes && listing !== undefined))) {
            stopped.set(container.token, done)
            held.add(container.token)
          } else if (allStopped && pass < passes) {
            again.push({ container, done })
          } else {
            platform.resume(container, done)
          }
        }
        open = again
      }
      return held
    },
    release(container) {
      if (platform === undefined) return
      const done = stopped.get(container.token) ?? platform.members([container]).get(container.token)?.filter((pid) => pid !== container.pid) ?? []
      platform.resume(container, done)
      stopped.delete(container.token)
    },
  }
}

/** Host operations, including a membership listing independent of CPU sampling.
 *  An unavailable kernel API leaves the platform unanswered. */
export function hostProcessorPlatform(): ProcessorPlatform | undefined {
  if (process.platform === "win32") {
    const jobs = windowsJobApi()
    const processes = windowsProcessApi()
    return jobs === undefined || processes === undefined ? undefined : windowsProcessorPlatform(jobs, processes)
  }
  return bunContainerProbe.procfs || bunContainerProbe.libproc ? posixProcessorPlatform(bunContainerProbe) : undefined
}

/** A process group. */
export function posixProcessorPlatform(
  probe: ContainerProbe,
  signal: (pid: number, name: "SIGSTOP" | "SIGCONT") => boolean = signalPid,
  linuxRunnableThreads: (pid: number) => number = procRunnableThreads,
): ProcessorPlatform {
  const listGroups = groupReader(probe)
  const runnable = probe.libproc ? (pid: number) => probe.libproc?.runnableThreads(pid) ?? 0 : linuxRunnableThreads
  return {
    measure(containers) {
      const groups = listGroups(containers.map((container) => container.pid))
      const listing = byToken(containers, groups)
      const readings = new Map<string, ProcessorReading>()
      for (const [token, members] of listing) {
        let threads = 0
        let seconds = 0
        for (const pid of members) {
          threads += runnable(pid)
          seconds += groups.seconds(pid)
        }
        readings.set(token, { threads, seconds })
      }
      return probe.procfs ? { readings, listing } : { readings }
    },
    members: (containers) => byToken(containers, listGroups(containers.map((container) => container.pid))),
    stop: (_container, pid) => signal(pid, "SIGSTOP"),
    // Continuing the whole group also reaches a member stopped by anything
    // else, which a held command never wants left stopped.
    resume: (container) => { signal(-container.pid, "SIGCONT") },
  }
}

/** A job object. Each use opens the job by name and closes it again: a handle
 *  kept here would keep the job, and so the command, alive after its owners
 *  closed theirs. */
export function windowsProcessorPlatform(jobs: WindowsJobApi, processes: Pick<WindowsProcessApi, "runnableThreads">): ProcessorPlatform {
  const withJob = <T>(container: ContainerRef, use: (job: WindowsJob) => T): T | undefined => {
    const opened = jobs.open(windowsContainerName(container.token))
    if (opened.kind !== "opened") return undefined
    try {
      return use(opened.job)
    } finally {
      opened.job.close()
    }
  }
  return {
    measure(containers) {
      const readings = new Map<string, ProcessorReading>()
      if (containers.length === 0) return { readings }
      // One snapshot of the system answers every container.
      const runnable = processes.runnableThreads()
      if (runnable === undefined) return { readings }
      for (const container of containers) {
        const reading = withJob(container, (job) => {
          const members = job.pids()
          const seconds = job.processorSeconds()
          if (members === undefined || seconds === undefined) return undefined
          let threads = 0
          for (const pid of members) threads += runnable.get(pid) ?? 0
          return { threads, seconds }
        })
        if (reading !== undefined) readings.set(container.token, reading)
      }
      return { readings }
    },
    members: (containers) => new Map(containers.flatMap((container) => {
      const members = withJob(container, (job) => job.pids())
      return members === undefined ? [] : [[container.token, members] as const]
    })),
    stop: (container, pid) => withJob(container, (job) => job.suspend(pid)) === true,
    resume: (container, stopped) => { withJob(container, (job) => { for (const pid of stopped) job.resume(pid) }) },
  }
}

/** The groups of `listing` by the token of the container that each one is. */
function byToken(containers: readonly ContainerRef[], listing: GroupListing): MemberListing {
  return new Map(containers.flatMap((container) => {
    const members = listing.members.get(container.pid)
    return members === undefined ? [] : [[container.token, members] as const]
  }))
}

/** One listing of process groups. */
interface GroupListing {
  /** The members of each group. A group whose listing did not answer is
   *  absent. */
  readonly members: ReadonlyMap<number, readonly number[]>
  /** The processor time a listed member has used, in seconds, with that of
   *  every child it collected. A member the kernel did not answer for, such
   *  as one that ended since the listing, counts none. */
  seconds(pid: number): number
}

/** `/proc` states processor time in clock ticks of `USER_HZ`, which is 100 a
 *  second on every architecture that Bun runs on. */
const LINUX_TICKS_PER_SECOND = 100

function groupReader(probe: ContainerProbe): (pgids: readonly number[]) => GroupListing {
  if (probe.procfs) {
    const procfs = probe.procfs
    // One `/proc` scan answers every group at once, and the line that names
    // a member's group also states its processor time.
    return (pgids) => {
      const wanted = new Set(pgids)
      const members = new Map<number, number[]>()
      const ticks = new Map<number, number>()
      const listing: GroupListing = { members, seconds: (pid) => (ticks.get(pid) ?? 0) / LINUX_TICKS_PER_SECOND }
      if (wanted.size === 0) return listing
      const pids = procfs.listPids()
      if (pids === undefined) return listing
      for (const pgid of wanted) members.set(pgid, [])
      for (const pid of pids) {
        const read = procfs.readStat(pid)
        if (read.kind !== "content") continue
        const stat = parseProcStat(read.text)
        if (stat === undefined || !wanted.has(stat.pgid)) continue
        members.get(stat.pgid)?.push(pid)
        ticks.set(pid, stat.processorTicks)
      }
      return listing
    }
  }
  if (probe.libproc) {
    const libproc = probe.libproc
    return (pgids) => {
      const members = new Map<number, readonly number[]>()
      for (const pgid of pgids) {
        const listed = libproc.group(pgid)
        if (listed !== undefined) members.set(pgid, listed)
      }
      return { members, seconds: (pid) => libproc.processorSeconds(pid) ?? 0 }
    }
  }
  return () => ({ members: new Map(), seconds: () => 0 })
}

/** Counts the threads of `pid` in state R, which Linux uses for both running
 *  and waiting for a processor. A process that exited counts none. */
function procRunnableThreads(pid: number): number {
  try {
    let runnable = 0
    for (const thread of fs.readdirSync(`/proc/${pid}/task`)) {
      try {
        if (parseProcStat(fs.readFileSync(`/proc/${pid}/task/${thread}/stat`, "utf8"))?.state === "R") runnable += 1
      } catch {
        // A thread that ended since the listing is not runnable.
      }
    }
    return runnable
  } catch {
    return 0
  }
}

/** False only when the kernel refused the signal. A member that exited
 *  since the listing needs no signal. */
function signalPid(pid: number, name: "SIGSTOP" | "SIGCONT"): boolean {
  try {
    process.kill(pid, name)
    return true
  } catch (error) {
    return typeof error === "object" && error !== null && "code" in error && error.code === "ESRCH"
  }
}
