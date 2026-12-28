import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import type { HostMessage } from "../../../src/protocol/client/host/editor-host.js"
import { SocketBridge } from "./socket-bridge.js"

async function attach(t: { after: (fn: () => void) => void }, answer: Buffer) {
  const directory = mkdtempSync(join(tmpdir(), "flywheel-socket-bridge-"))
  const socketPath = join(directory, "runtime.sock")
  const received: Buffer[] = []
  const server = net.createServer((socket) => {
    socket.once("data", (bytes) => {
      received.push(Buffer.from(bytes))
      socket.end(answer)
    })
  })
  await new Promise<void>((resolve) => server.listen(socketPath, resolve))
  t.after(() => {
    server.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const messages: HostMessage[] = []
  const closed = Promise.withResolvers<void>()
  const bridge = new SocketBridge({ socketPath, projectRoot: "/other/project", credential: "secret" }, (message) => {
    messages.push(message)
    if (message.type === "socket.closed") closed.resolve()
  })
  t.after(() => bridge.dispose())
  bridge.handle({ type: "socket.open", id: 4 })
  await closed.promise
  return { received, messages }
}

test("account bridge attaches before opening and forwards coalesced readiness bytes", async (t) => {
  const { messages, received } = await attach(t, Buffer.concat([
    Buffer.from('{"flywheel":"account.attach.ready"}\n'),
    Buffer.from([9, 8, 7]),
  ]))

  // The preface selects the project and nothing more: the client's identity
  // travels inside the protocol, where the runtime checks it at every attach.
  assert.equal(received[0]!.toString(), '{"flywheel":"account.attach","intent":"runtime","projectRoot":"/other/project","credential":"secret"}\n')
  assert.deepEqual(messages, [
    { type: "socket.opened", id: 4 },
    { type: "socket.data", id: 4, bytes: new Uint8Array([9, 8, 7]) },
    { type: "socket.closed", id: 4 },
  ])
})

test("account bridge passes on each report that the project is still opening, so a long open is not silence", async (t) => {
  const phase = '{"flywheel":"serve.startup.phase","label":"Upgrading stored facts"}\n'
  const { messages } = await attach(t, Buffer.from(`${phase}${phase}{"flywheel":"account.attach.ready"}\n`))

  assert.deepEqual(messages, [
    { type: "socket.opening", id: 4 },
    { type: "socket.opening", id: 4 },
    { type: "socket.opened", id: 4 },
    { type: "socket.closed", id: 4 },
  ])
})

test("account bridge closes a channel the account service refuses, with the refusal's words", async (t) => {
  const { messages } = await attach(t, Buffer.from('{"flywheel":"account.attach.failed","error":"project root is not a directory"}\n'))

  assert.deepEqual(messages, [{ type: "socket.closed", id: 4, error: "project root is not a directory" }])
  const released = await attach(t, Buffer.from('{"flywheel":"account.attach.failed","error":"Released","refusal":{"kind":"project-released"}}\n'))
  assert.deepEqual(released.messages, [{ type: "socket.closed", id: 4, error: "Released", refusal: { kind: "project-released" } }])
})
