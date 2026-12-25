import { createHash } from "node:crypto"
import { readFileSync, readlinkSync } from "node:fs"
import { uptime } from "node:os"

let own: string | undefined

/** The system this process runs on, as a lock record names it, so that a
 *  reader on another system that has the same folder, such as the host of a
 *  container, knows that neither its kernel nor the locks of its files answer
 *  for the holder (ARCH-RUNTIME-094).
 *
 *  The value is durable: records keep it. It is the platform, and on Linux
 *  also a short hash of the machine id, which tells a container or a virtual
 *  machine from its Linux host. The id itself is never written, because it is
 *  confidential to its machine. A container often has no id, and is then named
 *  by its platform alone. */
export function systemIdentity(): string {
  own ??= nameSystem(process.platform, () => readFileSync("/etc/machine-id", "utf-8"))
  return own
}

/** `systemIdentity` of a system with this platform and machine id file. */
export function nameSystem(platform: NodeJS.Platform, readMachineId: () => string): string {
  if (platform !== "linux") return platform
  let id: string
  try {
    id = readMachineId().trim()
  } catch {
    // boundary: a container has no such file, or one that it does not let this user read
    return platform
  }
  // An image that is not set up yet holds the word "uninitialized" or nothing.
  return /^[0-9a-f]{32}$/.test(id) ? `${platform}-${createHash("sha256").update(id).digest("hex").slice(0, 12)}` : platform
}

/** The number of the pid namespace that this process runs in, or undefined on
 *  a platform that has none. A pid names a process only inside its namespace,
 *  and two containers that start together can even have processes with one pid
 *  and one start stamp. The kernel gives each namespace its own number. */
export function pidNamespace(): number | undefined {
  ownPidNamespace ??= { number: readNamespace("pid") }
  return ownPidNamespace.number
}

let ownPidNamespace: { readonly number: number | undefined } | undefined

/** The container that this process runs in, as a lock record names it, or
 *  undefined on a platform that has none: the numbers of its UTS and cgroup
 *  namespaces. Another container differs in at least one of them, also one that
 *  shares the UTS namespace of its host. A command that a sandbox runs in a pid
 *  namespace of its own, as the guard of project changes does, keeps both. */
export function containerIdentity(): string | undefined {
  ownContainer ??= { name: readContainer() }
  return ownContainer.name
}

let ownContainer: { readonly name: string | undefined } | undefined

function readContainer(): string | undefined {
  const uts = readNamespace("uts")
  return uts === undefined ? undefined : `${uts}-${readNamespace("cgroup") ?? ""}`
}

function readNamespace(namespace: "pid" | "uts" | "cgroup"): number | undefined {
  if (process.platform !== "linux") return undefined
  try {
    const number = /^[a-z]+:\[(\d+)\]$/.exec(readlinkSync(`/proc/self/ns/${namespace}`))?.[1]
    return number === undefined ? undefined : Number(number)
  } catch {
    // boundary: a sandbox can hide procfs, and a kernel can lack one of these namespaces
    return undefined
  }
}

/** When this system started, in Unix milliseconds. */
export function systemStartedAt(): number {
  return Date.now() - uptime() * 1_000
}
