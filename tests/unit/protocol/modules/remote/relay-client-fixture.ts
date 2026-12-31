import { spyOn } from "bun:test"
import { Effect, Stream } from "effect"
import { Socket } from "effect/socket"

import * as backoff from "../../../../../src/protocol/runtime-liveness.js"
import * as channel from "../../../../../src/protocol/modules/remote/relay-channel.js"
import type { MachinePickerSnapshot } from "../../../../../src/protocol/modules/remote/machine-picker.js"
import * as creating from "../../../../../src/protocol/modules/remote/project-creation.js"
import { createRelayClient, type RelayClient, type RelayClientOptions } from "../../../../../src/protocol/modules/remote/relay-client.js"
import type { DeviceStore, PairedRuntime, RemoteSelection } from "../../../../../src/protocol/modules/remote/relay-device.js"
import type { Placement } from "../../../../../src/protocol/modules/remote/relay-protocol.js"

/** The shared machine and project picker that every relay client uses. The
 *  relay's sockets are replaced at the relay-channel seam, so presence reports
 *  and attach answers are driven by hand. */

export const selected = { runtimeId: "machine", placementId: "project" }
export const live: Placement = { id: "project", projectLabel: "Project", version: "0.0.8", protocolVersion: 2, state: "live" }
export const paired: PairedRuntime = { runtimeId: "machine", publicKey: "", relay: "wss://relay.example", label: "Machine", pairedAt: 0 }
export const watches: Parameters<typeof channel.watchPresence>[] = []
export const restores: (() => void)[] = []
/** What the fake device store holds, read back by the tests. */
interface StoredDevice {
  runtimes: PairedRuntime[]
  selection: RemoteSelection | undefined
}

async function deviceStore(stored: StoredDevice): Promise<DeviceStore> {
  const keyPair = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"])
  return {
    device: { keyPair, deviceId: "device", publicKey: new Uint8Array(32) },
    label: () => "Laptop",
    setLabel: async () => {},
    runtimes: async () => stored.runtimes,
    // The phone's store reads the machine list and writes it back in two
    // transactions; the turn between them is where its writes can interleave.
    putRuntime: async (runtime) => {
      const current = stored.runtimes
      await Promise.resolve()
      stored.runtimes = [...current.filter((existing) => existing.runtimeId !== runtime.runtimeId), runtime]
    },
    removeRuntime: async (runtimeId) => {
      const current = stored.runtimes
      await Promise.resolve()
      stored.runtimes = current.filter((existing) => existing.runtimeId !== runtimeId)
    },
    selection: async () => stored.selection,
    setSelection: async (selection) => { stored.selection = selection },
  }
}

/** A device channel whose binary lane ends at once: enough for the attach to
 *  succeed and the sealed socket's run to settle. */
export function endedChannel(): channel.DeviceChannel {
  const streams: channel.RelayChannelStreams = {
    readable: new ReadableStream({ start: (controller) => controller.close() }),
    writable: new WritableStream(),
    closed: Promise.resolve({ code: 1000, reason: "", abrupt: false }),
  }
  // The client reads only the channel's streams, so the socket is one that has already closed and ignores every call.
  const ws: WebSocket = {
    url: "ws://relay.invalid/device/r1",
    readyState: 3,
    bufferedAmount: 0,
    protocol: "",
    extensions: "",
    binaryType: "arraybuffer",
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send() {},
    close() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
    CONNECTING: 0,
    OPEN: 1,
    CLOSING: 2,
    CLOSED: 3,
  }
  return { ws, streams }
}

/** Runs the client's socket, or the one given, once, the way the client's connection does. */
export function runSocket(relay: Pick<RelayClient, "socket">) {
  return Effect.runPromiseExit(Effect.gen(function*() {
    const socket = yield* Socket.Socket
    yield* Stream.runDrain(Socket.toStream(socket))
  }).pipe(Effect.provide(relay.socket)))
}

export function nextChange(relay: RelayClient, until: (snapshot: MachinePickerSnapshot) => boolean): Promise<MachinePickerSnapshot> {
  return new Promise((resolve) => {
    const unsubscribe = relay.onChange((snapshot) => {
      if (!until(snapshot)) return
      unsubscribe()
      resolve(snapshot)
    })
  })
}

export async function openClient(selection: RemoteSelection | undefined, options?: RelayClientOptions, close = () => {}) {
  watches.length = 0
  const stored: StoredDevice = { runtimes: [paired], selection }
  const watch = spyOn(channel, "watchPresence").mockImplementation((...args) => {
    watches.push(args)
    return { close }
  })
  const reconnect = spyOn(backoff, "reconnectBackoffMs").mockReturnValue(0)
  // A machine that records no project under an earlier id, unless a test says otherwise.
  const resolveLegacy = spyOn(creating, "resolveLegacyPlacement").mockResolvedValue(undefined)
  restores.push(() => watch.mockRestore(), () => reconnect.mockRestore(), () => resolveLegacy.mockRestore())
  const client = await createRelayClient(await deviceStore(stored), options)
  restores.unshift(() => client.close())
  return { client, stored, resolveLegacy }
}

export function closeClients(): void {
  for (const restore of restores.splice(0)) restore()
}
