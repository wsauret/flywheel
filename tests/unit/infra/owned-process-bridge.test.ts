import { describe, expect, test } from "bun:test"

import { connectOwnedProcessBridge, serveOwnedProcessBridge } from "../../../src/infra/owned-process-bridge.js"
import { createMessagePortProcessEndpoint } from "../../../src/infra/process/channels/internal-process-channel.js"
import type { GuardianCommand } from "../../../src/infra/supervision/guardian/process-guardian-protocol.js"
import type { GuardianGeneration, OwnershipClosure } from "../../../src/infra/process-supervisor.js"

const GUARDIAN_PID = 4_242

/** The generation a served bridge leases into, recorded so a frame the peer
 *  could not have produced can be seen to end it. */
function fakeGuardian() {
  const commands: GuardianCommand[] = []
  const closed = Promise.withResolvers<void>()
  let closes = 0
  const generation: GuardianGeneration = {
    pid: () => Promise.resolve(GUARDIAN_PID),
    request: (command) => {
      commands.push(command)
      return Promise.resolve({ kind: "released", token: command.token })
    },
    close: () => {
      closes += 1
      closed.resolve()
      return Promise.resolve({ settled: true })
    },
  }
  return {
    control: {
      openGeneration: () => Promise.resolve(generation),
      pid: () => Promise.resolve(GUARDIAN_PID),
    },
    commands,
    closed: closed.promise,
    closes: () => closes,
  }
}

describe("owned-process bridge frames", () => {
  test("preserves behavior through the typed endpoint contract", async () => {
    const guardian = fakeGuardian()
    const channel = new MessageChannel()
    const ownerEndpoint = createMessagePortProcessEndpoint({ port: channel.port1, decode: (value) => value })
    const workerEndpoint = createMessagePortProcessEndpoint({ port: channel.port2, decode: (value) => value })
    const bridge = serveOwnedProcessBridge({ endpoint: ownerEndpoint, guardian: guardian.control, closeDeadlineMs: 5 })
    const peer = connectOwnedProcessBridge({ endpoint: workerEndpoint, requestDeadlineMs: 20 })

    await peer.launcher.close()
    bridge.peerExited()
    expect(await bridge.close()).toEqual({ settled: true })
  })

  test("forwards an exact lease frame but ends the generation when the next has an extra key", async () => {
    const guardian = fakeGuardian()
    const channel = new MessageChannel()
    serveOwnedProcessBridge({ port: channel.port1, guardian: guardian.control, closeDeadlineMs: 5 })
    const command = { kind: "release", token: "owned:1" } satisfies GuardianCommand
    try {
      const reply = Promise.withResolvers<unknown>()
      channel.port2.addEventListener("message", (event) => reply.resolve(event.data), { once: true })
      channel.port2.start()
      channel.port2.postMessage({ v: 1, kind: "lease", id: 1, command })
      expect(await reply.promise).toMatchObject({ kind: "lease", id: 1 })
      expect(guardian.commands).toEqual([command])
      expect(guardian.closes()).toBe(0)

      channel.port2.postMessage({ v: 1, kind: "lease", id: 2, command, extra: 1 })
      await guardian.closed
      expect(guardian.commands).toEqual([command])
      expect(guardian.closes()).toBe(1)
    } finally {
      channel.port1.close()
      channel.port2.close()
    }
  })

  test("ends its lifetime and what it launched when the answering peer sends a frame it could not have produced", async () => {
    const channel = new MessageChannel()
    const peer = connectOwnedProcessBridge({ port: channel.port2, requestDeadlineMs: 20 })
    channel.port1.start()

    channel.port1.postMessage({ v: 1, kind: "closed", extra: 1 })
    await Bun.sleep(20)

    expect(peer.lifetime.aborted).toBe(true)
    await expect(peer.launcher.spawnOwned(["true"])).rejects.toThrow("launcher scope is closed")
    channel.port1.close()
  })
})

describe("owned-process bridge peer exit", () => {
  for (const timing of ["before", "during"] as const) {
    test(`peer exit ${timing} close releases the peer wait but still awaits the guardian`, async () => {
      const guardian = fakeGuardian()
      const completion = Promise.withResolvers<OwnershipClosure>()
      let guardianCloses = 0
      const generation = await guardian.control.openGeneration()
      generation.close = () => { guardianCloses++; return completion.promise }
      const channel = new MessageChannel()
      const bridge = serveOwnedProcessBridge({
        port: channel.port1,
        guardian: { ...guardian.control, openGeneration: async () => generation },
        closeDeadlineMs: 20,
      })
      try {
        if (timing === "before") {
          channel.port2.close()
          bridge.peerExited()
        }
        const closed = bridge.close()
        if (timing === "during") {
          channel.port2.close()
          bridge.peerExited()
        }
        for (let hop = 0; hop < 32; hop++) await Promise.resolve()
        expect(guardianCloses).toBe(1)
        expect(await Promise.race([closed, Promise.resolve("pending")])).toBe("pending")
        expect(bridge.close()).toBe(closed)

        const failure = { settled: false, reason: "guardian has not proved the generation empty" } as const
        completion.resolve(failure)
        expect(await closed).toEqual(failure)
        expect(guardianCloses).toBe(1)
      } finally {
        completion.resolve({ settled: true })
        channel.port1.close()
        channel.port2.close()
      }
    })
  }
})
