/** Whole-machine memory from Linux. File cache that Linux can reclaim is available (ARCH-TOOLS-102). */

import { readFileSync } from "node:fs"
import type { MachineMemory } from "../../../../protocol/modules/cloud-agents.js"

const STEP_BYTES = 256 * 1024 ** 2

function readLinuxMemory(read: (path: string) => string) {
  let info: string
  let stats: string
  try {
    info = read("/proc/meminfo")
    stats = read("/proc/vmstat")
  } catch {
    // A host without procfs can still run every tool.
    return undefined
  }
  const total = /^MemTotal:\s+(\d+) kB$/m.exec(info)?.[1]
  const available = /^MemAvailable:\s+(\d+) kB$/m.exec(info)?.[1]
  const killed = /^oom_kill (\d+)$/m.exec(stats)?.[1]
  if (!total || !available || !killed) return undefined
  return { totalBytes: Number(total) * 1024, usedBytes: (Number(total) - Number(available)) * 1024, killed: Number(killed) }
}

/** Sample from the first opening, not from process start: the running host is part of the image.
 *  Return only changes large enough to report, except that each new runtime gets the current totals. */
export function createMemorySampler(read = (path: string) => readFileSync(path, "utf8")) {
  let baseline: number | undefined
  let peakBytes = 0
  let sent: MachineMemory | undefined
  return (newRuntime: boolean): MachineMemory | undefined => {
    const sample = readLinuxMemory(read)
    if (!sample) return newRuntime ? sent : undefined
    baseline ??= sample.killed
    const kills = sample.killed - baseline
    peakBytes = Math.max(peakBytes, sample.usedBytes)
    if (!newRuntime && sent && kills === sent.kills && peakBytes - sent.peakBytes < STEP_BYTES) return undefined
    sent = { peakBytes, totalBytes: sample.totalBytes, kills }
    return sent
  }
}
