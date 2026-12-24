// The entry configures no log, so its records, such as the warning that names a usage database that was set aside, go to
// the account log. That is their home: the file belongs to a profile of the account, not to the project that opened it.
import { prioritizeEventLoop } from "../../../process/container/event-loop-priority.js";
import { serveMethods } from "../../../process/workers/worker-methods.js";
import { openServedUsageAuthority } from "./usage-authority-host.js";

// A turn waits for its settlement on this thread before its next step, so the thread is scheduled as the loop that
// waits for it is. A Worker does not inherit that class on macOS.
prioritizeEventLoop();
serveMethods(openServedUsageAuthority);
