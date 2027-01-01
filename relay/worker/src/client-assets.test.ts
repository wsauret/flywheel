import { describe, expect, jest, test } from "bun:test"

import { decodeRelayControlFrame, encodeAssetChunk } from "../../../src/protocol/modules/remote/relay-protocol.js"
import { ClientAssetServer } from "./client-assets.js"
import type { ClientCacheStorage } from "./client-cache.js"

/** When the relay gives up a client file, on a clock that the test moves. The
 *  route itself runs under workerd in `test/client-assets.test.ts`. */

const IDENTITY = "a".repeat(64)
const emptyStorage: ClientCacheStorage = { get: async () => new Map(), put: async () => {}, delete: async () => 0, list: async () => new Map() }

/** A relay asked for both files of a client, and the machine it asked. */
async function bothFilesAsked() {
  const asked = new Map<string, string>()
  const ws: WebSocket = Object.create(null)
  const server = new ClientAssetServer(
    emptyStorage,
    () => [{ ws, socketId: "control", placement: { id: "p", projectLabel: "p", version: "1", protocolVersion: 1, state: "live", clientIdentity: IDENTITY } }],
    (_ws, frame) => {
      const request = decodeRelayControlFrame(frame)
      if (request.type === "asset.request") asked.set(request.file, request.requestId)
    },
  )
  const answers = new Map<string, number>()
  const load = (file: string) => {
    void server.serve(new Request(`https://relay.example/client/r/${IDENTITY}/phone/${file}`), [IDENTITY, "phone", file]).then((response) => { answers.set(file, response.status) })
  }
  load("webview.js")
  load("webview.css")
  await settle()
  return { answers, id: (file: string) => asked.get(file) ?? "", chunk: (file: string) => { server.chunk(ws, "control", encodeAssetChunk(asked.get(file) ?? "", new Uint8Array(1000)).buffer) }, server }
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve()
}

describe("a client file from a machine on a slow uplink", () => {
  test("the file that waits behind another one is served, however long the first one takes", async () => {
    jest.useFakeTimers()
    try {
      const { answers, id, chunk, server } = await bothFilesAsked()
      server.started(id("webview.js"), "control")
      for (let part = 0; part < 12; part += 1) {
        jest.advanceTimersByTime(10_000)
        chunk("webview.js")
      }
      await server.ended(id("webview.js"), "control")
      jest.advanceTimersByTime(10_000)
      server.started(id("webview.css"), "control")
      chunk("webview.css")
      await server.ended(id("webview.css"), "control")
      await settle()
      expect(answers).toEqual(new Map([["webview.js", 200], ["webview.css", 200]]))
    } finally {
      jest.useRealTimers()
    }
  })

  test("a machine that stops sending is reported after fifteen seconds, for each file it owes", async () => {
    jest.useFakeTimers()
    try {
      const { answers, id, chunk, server } = await bothFilesAsked()
      server.started(id("webview.js"), "control")
      jest.advanceTimersByTime(10_000)
      chunk("webview.js")
      jest.advanceTimersByTime(14_000)
      await settle()
      expect(answers).toEqual(new Map())
      jest.advanceTimersByTime(1_000)
      await settle()
      expect(answers).toEqual(new Map([["webview.js", 503], ["webview.css", 503]]))
    } finally {
      jest.useRealTimers()
    }
  })
})
