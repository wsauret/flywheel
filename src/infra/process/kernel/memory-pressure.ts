import { dlopen, FFIType } from "bun:ffi"

import { openKernelApiOnce } from "./kernel-api-open.js"
import { readProcFile } from "./linux-procfs.js"

const darwinPressure = openKernelApiOnce("memory pressure sysctl", () => {
  const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
    sysctlbyname: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
  })
  const name = new TextEncoder().encode("kern.memorystatus_vm_pressure_level\0")
  const critical = 4 // DISPATCH_MEMORYPRESSURE_CRITICAL
  return () => {
    const level = new Int32Array(1)
    const size = new BigUint64Array([BigInt(level.byteLength)])
    return symbols.sysctlbyname(name, level, size, null, 0n) === 0 && level[0] === critical
  }
})

const windowsPressure = openKernelApiOnce("low memory notification", () => {
  const { symbols } = dlopen("kernel32.dll", {
    CreateMemoryResourceNotification: { args: [FFIType.i32], returns: FFIType.ptr },
    QueryMemoryResourceNotification: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
  })
  return () => {
    const handle = symbols.CreateMemoryResourceNotification(0) // LowMemoryResourceNotification
    if (!handle) return false
    try {
      const low = new Int32Array(1)
      return symbols.QueryMemoryResourceNotification(handle, low) !== 0 && low[0] !== 0
    } finally {
      symbols.CloseHandle(handle)
    }
  }
})

/** True only on a critical host reading. Linux reports how much memory can
 *  still be allocated without swapping, including reclaimable cache. Treat
 *  the last five percent as critical. */
export function criticalMemoryPressure(): boolean {
  if (process.platform === "darwin") return darwinPressure()?.() ?? false
  if (process.platform === "win32") return windowsPressure()?.() ?? false
  if (process.platform !== "linux") return false
  const info = readProcFile("/proc/meminfo")
  if (info.kind !== "content") return false
  const total = Number(/^MemTotal:\s+(\d+) kB$/m.exec(info.text)?.[1])
  const available = Number(/^MemAvailable:\s+(\d+) kB$/m.exec(info.text)?.[1])
  return total > 0 && available <= total * 0.05
}
