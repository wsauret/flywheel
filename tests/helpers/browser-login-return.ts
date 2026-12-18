/** Give the sign-in its own OS-assigned loopback port, as a provider does before it reports its page. */
export async function browserLoginPage() {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const redirect = new URL("/return", server.url)
  await server.stop(true)
  const state = crypto.randomUUID()
  const authorizeUri = `https://provider.example/authorize?${new URLSearchParams({ redirect_uri: redirect.href, state })}`
  return { authorizeUri, address: `${redirect.href}?state=${state}&code=test%2Bcode` }
}
