import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"

/** Where the records of a thread go. A sink never throws and never rejects:
 *  it reports a failure to the owner that opened it and drops the record. */
export interface LogSink {
  /** Append one whole line. */
  write(line: string): void
  /** Hold the calling thread until the written lines are in the file, for a
   *  bounded time at most. A sink on the calling thread has nothing to wait
   *  for. */
  drain(): void
  /** End the sink. A sink on the calling thread closes its file at once. */
  close(): void | Promise<void>
}

/** The files that one sink writes, one after another. */
export interface LogFileTarget {
  readonly directory: string
  /** The process and thread that the file names state, as `<pid>-<threadId>`. */
  readonly writer: string
  /** The size at which the sink rolls to a further file. */
  readonly maxBytes: number
  /** The permission bits of a new file. */
  readonly mode: number
}

/** What a sink tells the thread that owns the log directory. */
export interface LogFileEvents {
  /** A fresh file exists, so retention can run. */
  opened(): void
  failed(error: unknown): void
}

/** Opens the sink of a thread. `droppedLine` formats the one line that states
 *  how many lines a sink with a bounded queue dropped. */
export type OpenLogSink = (target: LogFileTarget, events: LogFileEvents, droppedLine: (records: number) => string | null) => LogSink

/** What `createLogFile` takes from the thread it runs on. */
interface LogFileRealm {
  /** The module itself, not its functions, so that each call reads the
   *  function that is current. */
  readonly fs: Pick<typeof fs, "openSync" | "writeSync" | "closeSync">
  readonly join: (directory: string, name: string) => string
  readonly randomUUID: () => string
  readonly launchStamp: (date: Date) => string
}

/** The launch timestamp a file name starts with. */
export function launchStamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, "")
}

/** The body of `openLogFile`. `LOG_FILE_SOURCE` holds its text, so it closes
 *  over nothing outside itself. */
function createLogFile(target: LogFileTarget, events: LogFileEvents, realm: LogFileRealm) {
  let descriptor: number | null = null
  // Tracked rather than read per line: the write is the one system call that
  // a line costs.
  let fileBytes = 0

  const close = (): void => {
    const open = descriptor
    descriptor = null
    if (open === null) return
    try {
      realm.fs.closeSync(open)
    } catch (error) {
      events.failed(error)
    }
  }

  return {
    close,
    drain() {},
    write(line: string): void {
      const bytes = Buffer.from(line)
      let written = 0
      try {
        if (descriptor === null) {
          const name = `${realm.launchStamp(new Date())}-${target.writer}-${realm.randomUUID()}.jsonl`
          descriptor = realm.fs.openSync(realm.join(target.directory, name), "wx", target.mode)
          fileBytes = 0
          events.opened()
        }
        while (written < bytes.length) written += realm.fs.writeSync(descriptor, bytes, written)
      } catch (error) {
        // Part of a line would join the next record into one line that no
        // reader parses, so the next record opens a fresh file instead.
        if (written > 0) close()
        events.failed(error)
        return
      }
      // Roll after the write, not before: the cap bounds file size, and a
      // record is never dropped or split to enforce it.
      fileBytes += written
      if (fileBytes >= target.maxBytes) close()
    },
  } satisfies LogSink
}

/** The sink that writes its files on the thread it is called on. A file opens
 *  at the first line, and a further one at the first line after a roll. Each
 *  line is one synchronous write, so it is in the file when `write` returns.
 *  The kernel then keeps it through any kill of the process; only a host crash
 *  or a power loss can lose it. No line is fsynced, because a disk flush for
 *  each record would hold the thread. */
export const openLogFile: OpenLogSink = (target, events) => createLogFile(target, events, { fs, join, randomUUID, launchStamp })

/** The source text of a module that defines `openLogFile`, for a thread that
 *  runs from a data URL and can import no module of this build. */
export const LOG_FILE_SOURCE = `import * as fs from "node:fs"; import { join } from "node:path"; import { randomUUID } from "node:crypto"; const openLogFile = (target, events) => (${createLogFile.toString()})(target, events, { fs, join, randomUUID, launchStamp: ${launchStamp.toString()} });`
