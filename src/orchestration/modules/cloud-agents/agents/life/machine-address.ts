import { Redacted } from "effect"
import type { AwsClient } from "../../aws/aws-client.js"
import { createMachineToken, MACHINE_PORT, type RunningMachine } from "../../aws/machines.js"
import type { MachineConnectionInput } from "../../connection/machine-connection.js"

/** The longest life that AWS gives a token, and how long one opens sockets here. A socket stays open after its token
 *  ended. */
const TOKEN_MINUTES = 60
const TOKEN_USE_MS = 45 * 60_000

/** Where a socket to a machine opens. The attempts to reach a new machine share one token. */
export function machineAddress(aws: AwsClient, { microvmId, endpoint }: RunningMachine): MachineConnectionInput["address"] {
  let held: { readonly token: Promise<Redacted.Redacted<string>>; readonly atMs: number } | undefined
  return async () => {
    if (!held || Date.now() - held.atMs > TOKEN_USE_MS) {
      const asked = { token: createMachineToken(aws, microvmId, TOKEN_MINUTES), atMs: Date.now() }
      held = asked
      asked.token.catch(() => { if (held === asked) held = undefined })
    }
    const token = await held.token
    return { url: `wss://${endpoint}/`, headers: Redacted.make({ "x-aws-proxy-auth": Redacted.value(token), "x-aws-proxy-port": String(MACHINE_PORT) }) }
  }
}
