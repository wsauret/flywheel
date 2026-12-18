import { expect, test } from "bun:test"
import { Redacted } from "effect"
import { listenForBrowserReturn } from "../../../../src/infra/platform/browser-login-return.js"
import { browserLoginPage } from "../../../helpers/browser-login-return.js"

test("only the expected path and state complete the login, once, with the whole address", async () => {
  const { authorizeUri, address } = await browserLoginPage()
  const login = new AbortController()
  try {
    const listener = await listenForBrowserReturn(authorizeUri, login.signal)
    expect(listener).toBeDefined()
    expect((await fetch(address.replace("/return", "/other"))).status).toBe(404)
    expect((await fetch(address.replace("state=", "state=other-"))).ok).toBe(false)
    const page = await fetch(address)
    expect(page.ok).toBe(true)
    expect(await page.text()).toContain("You can close this tab")
    expect(Redacted.value(await listener!.address)).toBe(address)
    await expect(fetch(address)).rejects.toMatchObject({ code: "ECONNREFUSED" })
  } finally {
    login.abort()
  }
})

test("aborting a localhost sign-in stops the listener", async () => {
  const { authorizeUri, address } = await browserLoginPage()
  const login = new AbortController()
  try {
    expect(await listenForBrowserReturn(authorizeUri.replace("127.0.0.1", "localhost"), login.signal)).toBeDefined()
    expect((await fetch(new URL("/other", address))).status).toBe(404)
  } finally {
    login.abort()
  }
  await expect(fetch(address)).rejects.toMatchObject({ code: "ECONNREFUSED" })
})

test.each(["https://localhost:1234", "http://example.com:1234", "http://localhost", "http://127.0.0.1:0"])("does not listen for a return to %s", async (redirect) => {
  const login = new AbortController()
  try {
    expect(await listenForBrowserReturn(`https://provider.example/?redirect_uri=${redirect}&state=x`, login.signal)).toBeUndefined()
  } finally {
    login.abort()
  }
})

test("a busy callback port leaves the other listener in charge", async () => {
  const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("other") })
  const login = new AbortController()
  try {
    const uri = `https://provider.example/?redirect_uri=http://localhost:${other.port}/return&state=x`
    expect(await listenForBrowserReturn(uri, login.signal)).toBeUndefined()
    expect(await (await fetch(other.url)).text()).toBe("other")
  } finally {
    login.abort()
    await other.stop(true)
  }
})
