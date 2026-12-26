/** How long the machine of an agent lives (PI-CLOUD-016). */

/** AWS ends a machine that lives longer, whatever it does. */
export const LONGEST_LIFE_MS = 8 * 60 * 60_000
/** AWS suspends a machine without traffic after the first time, and ends it after the second one. */
export const IDLE = { suspendAfterSeconds: 5 * 60, endAfterSeconds: 60 * 60 }
