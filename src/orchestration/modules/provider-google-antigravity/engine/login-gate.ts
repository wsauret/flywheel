import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { privateTemporaryRoot } from "../../../../infra/platform/files/private-temporary-root.js"
import { gateHookCommand } from "./hook-command.js"

/** Where the step gate of one login listens in this process, and the id that its hook queries carry (ARCH-PROVIDERS-087). */
export interface LoginGateAddress {
  readonly address: string
  readonly gateId: string
}

/**
 * The step gate address of the login directory `loginDir` in this process. Several Flywheel processes serve one login
 * (ARCH-PROVIDERS-091), and each engine's hook reaches its own process's gate through the engine's environment
 * (`GATE_HOOK_VARIABLE`), so the address names this process: a digest of the directory, which is also the gate id, and
 * this process's pid. A Unix socket path must stay short, so the socket lives in this user's private `fw-agy-<uid>`
 * temporary root, never in the login directory; on Windows it is a named pipe. A socket file that a gone process of a
 * reused pid left is removed when the gate opens (`openStepGate`). Throws when the temporary root belongs to another
 * user (`privateTemporaryRoot`).
 */
export function loginGateAddress(loginDir: string): LoginGateAddress {
  const gateId = createHash("sha256").update(loginDir).digest("hex").slice(0, 16)
  const name = `${gateId}-${String(process.pid)}`
  const address = process.platform === "win32" ? String.raw`\\.\pipe\fw-agy-${name}` : join(privateTemporaryRoot(tmpdir(), "fw-agy"), `${name}.sock`)
  return { address, gateId }
}

/** The gate hook command of the login directory `loginDir` for the engines of this process, which asks this process's
 *  step gate of the login. */
export function loginGateHookCommand(loginDir: string): string {
  const { address, gateId } = loginGateAddress(loginDir)
  return gateHookCommand({ address, loginGateId: gateId })
}
