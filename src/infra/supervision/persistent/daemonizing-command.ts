import { awaitWithAbortSignal } from "../../timing/abort.js"
import { DeadlineExceeded, withDeadline } from "../../timing/with-deadline.js"
import { launchPersistentSubprocess, type PersistentLaunchOptions } from "./persistent-subprocess.js"

export interface DaemonizingCommandOptions extends Pick<PersistentLaunchOptions, "env" | "stdin"> {
  readonly timeoutMs: number
  /** Ends the wait early. The command then finishes by itself. */
  readonly signal?: AbortSignal
}

/** Runs a command that leaves a process of its own running on purpose, such as one that starts its background service
 *  or one that holds the clipboard, and answers its exit code. An owned container would end that process with the
 *  command; nothing ends it here, so only a program whose process must outlive Flywheel runs this way (ARCH-TOOLS-047).
 *  Undefined when the command did not end within `timeoutMs`, which ends the command, or when `signal` aborted first.
 *  Rejects when the command did not start. */
export async function runDaemonizingCommand(command: readonly string[], { timeoutMs, signal, ...launch }: DaemonizingCommandOptions): Promise<number | undefined> {
  const started = await launchPersistentSubprocess(command, { ...launch, selfManaged: true, outsideJobs: true })
  try {
    return await withDeadline(awaitWithAbortSignal(started.exited, signal), timeoutMs)
  } catch (error) {
    if (error instanceof DeadlineExceeded) await started.stop()
    return undefined
  } finally {
    started.release()
  }
}
