import { encodeAccountFeedLine, type AccountFeedLine } from "../../../../../src/protocol/rpc/account-feed.js"
import type { AccountHostCapability } from "../../../host.js"

/** An account host whose feed the test publishes line by line. */
export function accountHost() {
  let send: (chunk: Uint8Array) => void = () => {}
  const revocations = new Set<() => void>()
  const connections: AbortSignal[] = []
  const account: AccountHostCapability = {
    machineId: "m", machineName: "Machine", projectId: "project",
    onRevoked(listener) { revocations.add(listener); return () => { revocations.delete(listener) } },
    connect(onData, signal) {
      connections.push(signal)
      send = onData
      return new Promise(resolve => { signal.addEventListener("abort", () => resolve(), { once: true }) })
    },
    async open() { throw new Error("Unexpected open") },
    async forget() { throw new Error("Unexpected removal") },
  }
  return {
    account, connections, revoke() { for (const revoke of revocations) revoke() },
    publish(...lines: AccountFeedLine[]) { send(new TextEncoder().encode(lines.map(encodeAccountFeedLine).join(""))) },
  }
}
