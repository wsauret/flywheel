import { commandMembers } from "./container-mark.js"
import { hostProcessorPlatform } from "./container-processor.js"
import type { ContainerRef } from "./process-container.js"
import { criticalMemoryPressure } from "../kernel/memory-pressure.js"
import { commandFootprintBytes } from "../kernel/process-memory.js"

interface CommandMemory {
  readonly bytes: ReadonlyMap<string, number>
  readonly critical: boolean
}

/** One sample per listed command, including its supervisor. The first listing
 *  of a pid owns its bytes for this sample. Members that exited or could not
 *  be read contribute nothing. Unproven pressure is not critical. */
export function measureCommandMemory(containers: readonly ContainerRef[]): CommandMemory {
  const bytes = new Map<string, number>()
  const counted = new Set<number>()
  const members = process.platform === "win32" ? hostProcessorPlatform()?.members(containers) : commandMembers(containers)
  for (const [token, pids] of members ?? []) {
    let total = 0
    for (const pid of pids) {
      if (counted.has(pid)) continue
      counted.add(pid)
      total += commandFootprintBytes(pid) ?? 0
    }
    bytes.set(token, total)
  }
  return { bytes, critical: criticalMemoryPressure() }
}
