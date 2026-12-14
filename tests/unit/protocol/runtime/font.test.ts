import { expect, test } from "bun:test"
import { Schema } from "effect"
import { FrontendMutationSchema, RuntimeQuerySchema, runtimeQueryResultSchema } from "../../../../src/protocol/rpc/runtime-protocol-schemas.js"
import { runtimeDispatchResultSchema } from "../../../../src/protocol/rpc/runtime-dispatch-result-schemas.js"

test("font requests accept no client paths and preserve status, install guidance and refusals", () => {
  const query = Schema.decodeUnknownSync(RuntimeQuerySchema)
  const dispatch = Schema.decodeUnknownSync(FrontendMutationSchema)
  expect(query({ type: "fontStatus" })).toEqual({ type: "fontStatus" })
  expect(dispatch({ type: "font.install" })).toEqual({ type: "font.install" })
  expect(() => query({ type: "fontStatus", sourceDir: "/scratch" })).toThrow()
  expect(() => dispatch({ type: "font.install", accountHome: "/scratch" })).toThrow()
  const status = { installed: false, installable: true, message: "Ready to install" }
  expect(Schema.decodeUnknownSync(runtimeQueryResultSchema("fontStatus"))(status)).toEqual(status)
  const result = Schema.decodeUnknownSync(runtimeDispatchResultSchema("font.install"))
  for (const value of [{ ok: true, message: "Choose the terminal font" }, { ok: false, error: "No space" }]) {
    expect(result(value)).toEqual(value)
  }
  expect(() => result({ ok: true })).toThrow()
})
