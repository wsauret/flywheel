import assert from "node:assert/strict"
import { test } from "node:test"

import { RpcClientError } from "effect/rpc"
import { Socket } from "effect/socket"
import { AccountAttachFailedError } from "../../../../src/protocol/runtime/app-service-types.js"
import { RuntimeLaneLost } from "../../../../src/protocol/client/runtime/connection-failures.js"
import { RuntimeProtocolError } from "../../../../src/protocol/rpc/runtime-protocol-schemas.js"
import { PROJECT_RELEASED_CLOSE_CODE } from "../../../../src/protocol/runtime/serve-handshake.js"
import { describeFailure } from "./failure-message.js"

// Every failure the transport raises shows in the same plain words, whatever
// layer named it. "Not delivered: Flywheel could not start a new session:
// RpcClientDefect: Unknown socket error" once reached the screen.
test("a transport failure reads as a dropped connection, never by an internal name", () => {
  const causes = [
    new Error("RpcClientDefect: Unknown socket error"),
    new RpcClientError.RpcClientError({ reason: new RpcClientError.RpcClientDefect({ message: "the socket stopped", cause: new Error("broke") }) }),
    new Error("SocketReadError: An error occurred during Read"),
    "RpcClientError",
    new RuntimeLaneLost(new Error("the lane the call ran on ended")),
  ]
  for (const cause of causes) {
    const words = describeFailure(cause)
    assert.match(words, /the connection to Flywheel dropped/)
    assert.doesNotMatch(words, /Rpc|Socket[A-Z]|Defect|lane/)
  }
})

test("a runtime's own refusal keeps its words", () => {
  assert.equal(describeFailure(new Error("the auth profile does not exist")), "the auth profile does not exist")
  assert.equal(describeFailure(new RuntimeLaneLost(new AccountAttachFailedError("Project released"))), "Project released")
  const mismatch = new RuntimeProtocolError({ kind: "client-mismatch", message: "Reload this page" })
  assert.equal(describeFailure(new RuntimeLaneLost(mismatch)), "Reload this page")
  // The runtime states the same refusal to an open lane as the code it closes the socket with.
  const released = new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: PROJECT_RELEASED_CLOSE_CODE }) })
  assert.equal(describeFailure(new RuntimeLaneLost(released)), "Project released")
})
