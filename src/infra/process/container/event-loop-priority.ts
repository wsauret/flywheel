import { dlopen, FFIType } from "bun:ffi"
import * as os from "node:os"

import { errorMessage } from "../../diagnostics/error-message.js"

/** `QOS_CLASS_USER_INITIATED`. The user-interactive class above it measured
 *  no better under load. */
const USER_INITIATED = 0x19

/** Schedules the calling thread's event loop ahead of tool commands, for a
 *  loop that carries an interrupt or that a turn waits on to settle its usage
 *  (ARCH-RUNTIME-021).
 *
 *  macOS orders threads by their class, and there the nice value alone made
 *  no measurable difference under load. No child process and no Worker
 *  inherits the class, so each such loop calls this at its own start.
 *
 *  Windows raises the whole process one priority class, and every thread of
 *  the process rises with it. Under load that Flywheel did not start (48 busy
 *  processes on 12 processors), a loop at the normal class waited up to 4.3 s.
 *  Raising only the loop's thread left waits of 1.5 to 2.7 s, because the
 *  runtime's network and garbage-collector threads stayed behind. One class up
 *  held the worst wait at 32 to 100 ms. A child process does not inherit a
 *  class above normal: it starts at normal, and a lowered tool command stays
 *  lowered by its job.
 *
 *  Linux schedules by the process priority that tool commands lower, so this
 *  does nothing there. A class that cannot be set is recorded and never stops
 *  the start. */
export function prioritizeEventLoop(setClass: () => void = setPlatformClass): void {
  try {
    setClass()
  } catch (error) {
    // Loaded only here, so a start that succeeds loads no log.
    void import("../../diagnostics/log.js")
      .then(({ Log }) => { Log.create({ service: "event-loop-priority" }).warn("this event loop could not be scheduled ahead of tool commands", { error: errorMessage(error) }) })
      .catch(() => {})
  }
}

function setPlatformClass(): void {
  if (process.platform === "darwin") setUserInitiatedClass()
  if (process.platform === "win32") raiseNormalProcess()
}

/** Raises the calling process from the normal Windows priority class to the
 *  one above it. Any other class stays: a process above normal was raised by
 *  another of its loops or by a person, and one below normal was lowered by a
 *  person or is held there by the job of the tool command that started it. */
export function raiseNormalProcess({ getPriority, setPriority }: Pick<typeof os, "getPriority" | "setPriority"> = os): void {
  const { PRIORITY_NORMAL, PRIORITY_ABOVE_NORMAL } = os.constants.priority
  if (getPriority() === PRIORITY_NORMAL) setPriority(PRIORITY_ABOVE_NORMAL)
}

function setUserInitiatedClass(): void {
  const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
    pthread_set_qos_class_self_np: { args: [FFIType.u32, FFIType.i32], returns: FFIType.i32 },
  })
  const code = symbols.pthread_set_qos_class_self_np(USER_INITIATED, 0)
  if (code !== 0) throw new Error(`pthread_set_qos_class_self_np answered ${code}`)
}
