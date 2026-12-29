export const PROJECT_COLOR_COUNT = 12

/** Whether a value names one of the account's project color presets. */
export function isProjectColorSlot(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < PROJECT_COLOR_COUNT
}

/** Reserves the first free preset, then the one whose newest project use was
 *  longest ago. Forgotten projects keep their color but do not reserve it. */
export function projectColorAllocator(projects: Iterable<{ readonly lastAttachedAt: number; readonly colorSlot: number | undefined }>): (at: number) => number {
  const newest = Array.from({ length: PROJECT_COLOR_COUNT }, () => -Infinity)
  for (const { colorSlot, lastAttachedAt } of projects) {
    // SAFETY: Project records accept only slots below PROJECT_COLOR_COUNT.
    if (colorSlot !== undefined) newest[colorSlot] = Math.max(newest[colorSlot]!, lastAttachedAt)
  }
  return (at) => {
    const oldest = Math.min(...newest)
    const slot = newest.indexOf(oldest)
    newest[slot] = Math.max(oldest, at)
    return slot
  }
}
