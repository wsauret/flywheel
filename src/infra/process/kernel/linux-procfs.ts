import * as fs from "node:fs"

/** One read of a procfs file. `absent` proves the file does not exist, which
 *  for `/proc/<pid>/stat` proves the pid holds no process; `unreadable` proves
 *  nothing. */
export type ProcRead =
  | { readonly kind: "content"; readonly text: string }
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable" }

/** The procfs a Linux host exposes. Answering from `/proc` needs no external
 *  program, so it works on minimal containers that ship no process tools. */
export interface Procfs {
  readStat(pid: number): ProcRead
  /** `/proc/<pid>/environ`: the environment the process started with, as
   *  NUL-separated entries. Only a process of the same user answers. */
  readEnviron(pid: number): ProcRead
  /** Numeric `/proc` entries, or nothing when the listing itself failed. */
  listPids(): readonly number[] | undefined
  /** `/proc/sys/kernel/random/boot_id`, the UUID the kernel draws at boot. */
  bootId(): ProcRead
}

interface ProcStat {
  readonly state: string
  readonly ppid: number
  readonly pgid: number
  readonly threads: number
  readonly startTime: string
  /** The clock ticks of processor time the process has used, with those of
   *  every child it waited for: a child that ends hands its whole count to
   *  the parent that waits for it. */
  readonly processorTicks: number
}

/** stat is `pid (comm) state ppid pgrp session ...` with utime, stime,
 *  cutime, and cstime at fields 14 to 17, num_threads at field 20, and
 *  starttime at field 22. comm may contain spaces and parentheses, so
 *  fields are counted from the last `)`. Kernel threads report pgrp 0; they
 *  are valid rows that can never be members of a userland group, so rejecting
 *  them would leave every scan of a real host unproven. */
export function parseProcStat(text: string): ProcStat | undefined {
  const close = text.lastIndexOf(")")
  if (close < 0) return undefined
  const fields = text.slice(close + 1).trim().split(/\s+/)
  const state = fields[0]
  const ppid = Number(fields[1] ?? Number.NaN)
  const pgid = Number(fields[2] ?? Number.NaN)
  const threads = Number(fields[17] ?? Number.NaN)
  const startTime = fields[19]
  const processorTicks = Number(fields[11]) + Number(fields[12]) + Number(fields[13]) + Number(fields[14])
  if (state === undefined || !Number.isSafeInteger(ppid) || !Number.isSafeInteger(pgid) || pgid < 0 || !Number.isSafeInteger(threads) || startTime === undefined || !Number.isSafeInteger(processorTicks)) return undefined
  return { state, ppid, pgid, threads, startTime, processorTicks }
}

/** Whether the process exited and only waits to be reaped. The zombie state
 *  alone does not prove it: a group leader whose own thread ended while other
 *  threads still run shows that state too, and that process still runs. */
export function procExited(stat: ProcStat): boolean {
  return stat.state.startsWith("Z") && stat.threads <= 1
}

/** Reads a procfs text file, distinguishing an absent file from a refused read. */
export function readProcFile(filePath: string): ProcRead {
  try {
    return { kind: "content", text: fs.readFileSync(filePath, "utf8") }
  } catch (err) {
    const code = err instanceof Error && "code" in err ? err.code : undefined
    return code === "ENOENT" || code === "ESRCH" ? { kind: "absent" } : { kind: "unreadable" }
  }
}

/** The `/proc` of this host. */
export const linuxProcfs: Procfs = {
  readStat: (pid) => readProcFile(`/proc/${pid}/stat`),
  readEnviron: (pid) => readProcFile(`/proc/${pid}/environ`),
  bootId: () => readProcFile("/proc/sys/kernel/random/boot_id"),
  listPids() {
    try {
      const pids = fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name)).map(Number)
      return pids.length > 0 ? pids : undefined
    } catch {
      return undefined
    }
  },
}
