import { afterEach, expect, test } from "bun:test"
import { join } from "node:path"

import { readAccountFeed } from "../../../../src/cli/account-service/account-feed-connection.js"
import { temporaryDirectories } from "../../../helpers/directories.js"

const temporary = temporaryDirectories()
const servers: Array<{ stop(closeActiveConnections?: boolean): void }> = []

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true)
})

/** An account service socket that runs `answer` on each connection that sent its preface. */
function serve(answer: (socket: { write(bytes: string): number; end(): void }) => void) {
  const path = join(temporary("flywheel-feed-"), "account.sock")
  const prefaces: string[] = []
  const closed = Promise.withResolvers<void>()
  servers.push(Bun.listen({ unix: path, socket: { data(socket, chunk) { prefaces.push(new TextDecoder().decode(chunk)); answer(socket) }, close() { closed.resolve() } } }))
  return { path, prefaces, closed: closed.promise }
}

const preface = new TextEncoder().encode("preface\n")

test("sends the preface, hands over what the service writes, and settles when the service ends the connection", async () => {
  const service = serve((socket) => {
    socket.write("first\n")
    socket.end()
  })
  let received = ""
  await readAccountFeed(service.path, preface, (chunk) => { received += new TextDecoder().decode(chunk) }, new AbortController().signal)
  expect(service.prefaces).toEqual(["preface\n"])
  expect(received).toBe("first\n")
})

test("rejects when no service listens", async () => {
  await expect(readAccountFeed(join(temporary("flywheel-feed-"), "absent.sock"), preface, () => {}, new AbortController().signal)).rejects.toThrow()
})

test("an abort ends the connection, and one before the connection opened sends nothing", async () => {
  const stop = new AbortController()
  const service = serve((socket) => { socket.write("line\n") })
  await readAccountFeed(service.path, preface, () => { stop.abort() }, stop.signal)
  await service.closed

  const early = new AbortController()
  const other = serve(() => {})
  const read = readAccountFeed(other.path, preface, () => {}, early.signal)
  early.abort()
  await read
  await other.closed
  expect(other.prefaces).toEqual([])
})
