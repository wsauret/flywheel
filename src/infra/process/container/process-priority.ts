import { dlopen, FFIType } from "bun:ffi"
import { writeFileSync } from "node:fs"
import { setPriority } from "node:os"

/** The only reduced scheduling policy Flywheel promises for owned work. */
export type ProcessPriority = "background"

const BACKGROUND_NICE = 10
const PRIO_PROCESS = 0

/** The two calls a process makes about its own nice value. */
interface PriorityApi {
  readonly symbols: {
    getpriority(which: number, who: number): number
    setpriority(which: number, who: number, nice: number): number
  }
}

let opened: PriorityApi | undefined
let unavailable = false

function openPriorityApi(): PriorityApi {
  const library = process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6"
  return dlopen(library, {
    getpriority: { args: [FFIType.i32, FFIType.u32], returns: FFIType.i32 },
    setpriority: { args: [FFIType.i32, FFIType.u32, FFIType.i32], returns: FFIType.i32 },
  })
}

function priorityApi(): PriorityApi | undefined {
  if (process.platform === "win32" || unavailable) return undefined
  if (opened) return opened
  try {
    opened = openPriorityApi()
    return opened
  } catch {
    unavailable = true
    return undefined
  }
}

/** Establishes and reads back a required policy before an owned payload
 *  starts. A process that already runs at or below background priority, such
 *  as one under a person's own `nice -n 15`, keeps its value: only a
 *  privileged process may raise it. */
export function establishProcessPriority(priority: ProcessPriority | undefined, api: PriorityApi | undefined = priorityApi()): boolean {
  if (priority === undefined || process.platform === "win32") return true
  if (!api) return false
  const lowered = (): boolean => {
    const nice = api.symbols.getpriority(PRIO_PROCESS, 0)
    return nice >= BACKGROUND_NICE && nice <= 19
  }
  return lowered() || (api.symbols.setpriority(PRIO_PROCESS, 0, BACKGROUND_NICE) === 0 && lowered())
}

/** The kernel admits one unprivileged change of a session's weight per 100 ms
 *  on the whole host. */
const SESSION_WEIGHT_RETRY_MS = 110

interface SessionWeightSeams {
  readonly write: (nice: number) => void
  readonly sleep: (ms: number) => Promise<void>
}

const SESSION_WEIGHT_SEAMS: SessionWeightSeams = {
  write(nice) { if (process.platform === "linux") writeFileSync("/proc/self/autogroup", String(nice)) },
  sleep: (ms) => Bun.sleep(ms),
}

/** Lowers the whole session of the calling process to background priority,
 *  which only a process that leads a session of its own may ask for.
 *
 *  Where no CPU cgroup separates two sessions, Linux can share the processor
 *  between sessions first (`sched_autogroup`), and then a nice value counts
 *  only inside its own session. There a command at nice 10 in its own session
 *  took as much of the processor as one at nice 0. The weight reaches the
 *  processes that already run, so no payload waits for it. A kernel without
 *  session weights needs none, and macOS and Windows have none. Rejects when
 *  the kernel refuses for any reason other than its rate limit. */
export async function lowerSessionPriority({ write, sleep }: SessionWeightSeams = SESSION_WEIGHT_SEAMS): Promise<void> {
  for (;;) {
    try {
      write(BACKGROUND_NICE)
      return
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined
      if (code === "ENOENT") return
      if (code !== "EAGAIN") throw error
    }
    await sleep(SESSION_WEIGHT_RETRY_MS)
  }
}

/** Lowers the running process `pid` from outside it, and the processes it
 *  starts after that inherit the priority. For a Windows launch that has
 *  neither a supervisor nor a job to lower it. Throws when the system
 *  refuses, which a process that already ended also causes. */
export function lowerProcessPriority(pid: number): void {
  setPriority(pid, BACKGROUND_NICE)
}
