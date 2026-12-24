import { dlopen, FFIType } from "bun:ffi"

import { errorMessage } from "../../diagnostics/error-message.js"

/** `QOS_CLASS_USER_INITIATED`. The user-interactive class above it measured
 *  no better under load. */
const USER_INITIATED = 0x19

/** Schedules the calling thread's event loop ahead of tool commands, for a
 *  loop that carries an interrupt (ARCH-RUNTIME-021).
 *
 *  macOS orders threads by their class, and there the nice value alone made
 *  no measurable difference under load. No child process and no Worker
 *  inherits the class, so each such loop calls this at its own start. Linux
 *  and Windows schedule by the process priority that tool commands lower, so
 *  this does nothing there. A class that cannot be set is recorded and never
 *  stops the start. */
export function prioritizeEventLoop(setClass: () => void = setUserInitiatedClass): void {
  try {
    setClass()
  } catch (error) {
    // Loaded only here, so a start that succeeds loads no log.
    void import("../../diagnostics/log.js")
      .then(({ Log }) => { Log.create({ service: "event-loop-priority" }).warn("this event loop could not be scheduled ahead of tool commands", { error: errorMessage(error) }) })
      .catch(() => {})
  }
}

function setUserInitiatedClass(): void {
  if (process.platform !== "darwin") return
  const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
    pthread_set_qos_class_self_np: { args: [FFIType.u32, FFIType.i32], returns: FFIType.i32 },
  })
  const code = symbols.pthread_set_qos_class_self_np(USER_INITIATED, 0)
  if (code !== 0) throw new Error(`pthread_set_qos_class_self_np answered ${code}`)
}
