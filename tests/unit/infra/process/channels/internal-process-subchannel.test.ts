import { describe, expect, test } from "bun:test"

import { createMessagePortProcessEndpoint } from "../../../../../src/infra/process/channels/internal-process-channel.js"
import { createInternalProcessSubchannel } from "../../../../../src/infra/process/channels/internal-process-subchannel.js"

describe("internal process subchannels", () => {
  test("isolates tagged traffic and closing one borrower leaves its sibling live", async () => {
    const channel = new MessageChannel()
    const owner = createMessagePortProcessEndpoint({ port: channel.port1, decode: (value) => value })
    const peer = createMessagePortProcessEndpoint({ port: channel.port2, decode: (value) => value })
    const ownerGuardian = createInternalProcessSubchannel(owner, "guardian")
    const ownerPersistent = createInternalProcessSubchannel(owner, "persistent")
    const peerGuardian = createInternalProcessSubchannel(peer, "guardian")
    const peerPersistent = createInternalProcessSubchannel(peer, "persistent")
    const guardianMessages: unknown[] = []
    const persistentMessages: unknown[] = []
    peerGuardian.onMessage((message) => { guardianMessages.push(message) })
    const delivered = Promise.withResolvers<void>()
    peerPersistent.onMessage((message) => {
      persistentMessages.push(message)
      if (message === "still live") delivered.resolve()
    })

    try {
      await ownerGuardian.send({ value: "guardian" })
      await owner.send({ channel: "other", payload: "unexpected" })
      await owner.send({ channel: "persistent", payload: { value: "persistent" } })
      ownerGuardian.close("guardian borrower closed")
      await expect(ownerGuardian.send("late")).rejects.toThrow("guardian borrower closed")
      await ownerPersistent.send("still live")
      await delivered.promise

      expect(guardianMessages).toEqual([{ value: "guardian" }])
      expect(persistentMessages).toEqual([{ value: "persistent" }, "still live"])

      owner.close("control owner closed")
      await owner.closed
      await expect(owner.send("late")).rejects.toThrow("control owner closed")
      await expect(ownerPersistent.closed).resolves.toBeUndefined()
      await expect(peerPersistent.closed).resolves.toBeUndefined()
      await expect(peerPersistent.send("late")).rejects.toThrow("peer closed")
    } finally {
      owner.close()
      peer.close()
    }
  })
})
