import net from "node:net"
import { join } from "node:path"

import { createAccountAttachResponseReader, encodeAccountAttach } from "../../../../src/protocol/runtime/account-attach.js"
import type { ProjectDataFolder } from "../../../../src/protocol/runtime/project-acts.js"
import type { RuntimeSocketTarget } from "./node-socket.js"

const TIMEOUT_MS = 10_000

/** Asks the account service where the data of the target's project is now. A
 *  move changes it while a window is open, so each caller asks again and keeps
 *  no answer.
 *
 *  A service that closes without an answer is a release up to v0.1.7, which
 *  does not know the question and keeps the data in the project's folder.
 *  Rejects on a refusal, on a transport error, and on the timeout. The socket
 *  is destroyed in every case. */
export function resolveDataFolder(target: RuntimeSocketTarget, timeoutMs = TIMEOUT_MS): Promise<ProjectDataFolder> {
  const { promise, resolve, reject } = Promise.withResolvers<ProjectDataFolder>()
  const socket = net.connect(target.socketPath)
  const reader = createAccountAttachResponseReader()
  const timer = setTimeout(() => { reject(new Error(`the account service did not say where the project's data is within ${timeoutMs}ms`)) }, timeoutMs)
  socket.once("connect", () => { socket.write(encodeAccountAttach({ intent: "project", request: { kind: "data-folder", root: target.projectRoot }, credential: target.credential })) })
  socket.on("data", (chunk: Buffer) => {
    const response = reader.push(chunk)
    if (response.kind === "project" && response.answer.kind === "data-folder") resolve(response.answer)
    else if (response.kind !== "pending") reject(new Error(response.kind === "failed" ? response.error : "the account service gave another answer than where the project's data is"))
  })
  socket.once("error", reject)
  socket.once("close", () => { resolve({ kind: "data-folder", directory: join(target.projectRoot, ".flywheel"), former: [] }) })
  return promise.finally(() => {
    clearTimeout(timer)
    socket.destroy()
  })
}
