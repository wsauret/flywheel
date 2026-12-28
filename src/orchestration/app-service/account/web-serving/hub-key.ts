import { createHmac, randomBytes } from "node:crypto"
import { Redacted } from "effect"

import { Log } from "../../../../infra/diagnostics/log.js"
import { authorizeToken, loadOrCreateToken } from "./token-auth.js"

const log = Log.create({ service: "hub-key" })

/** Long enough for a person to open by hand a link that the web command printed. */
const CODE_LIFETIME_MS = 5 * 60_000

/** The browser key of one lane's hub, and the codes that a browser exchanges
 *  for it (ARCH-PROTOCOL-083). The key lives in its file, so it outlives the
 *  service; a code lives only in this process. */
export interface HubKey {
  /** A new code that works once, within minutes. Rejects when the key cannot
   *  be read or made, because no browser could then use the code. */
  readonly mintCode: () => Promise<string>
  /** The key, for a code that works. The code never works again. */
  readonly redeem: (code: string | undefined) => Promise<string | undefined>
  /** Durable credential scoped to a project listener, never the hub key. */
  readonly projectGrant: (id: string, origin: string) => Promise<string>
  readonly admits: (key: string | undefined) => Promise<boolean>
}

/** The key at `path`, which its first use reads or makes. */
export function createHubKey(path: string, now: () => number = Date.now): HubKey {
  const codes = new Map<string, number>()
  let loading: Promise<Redacted.Redacted<string>> | undefined
  const load = (): Promise<Redacted.Redacted<string>> => {
    loading ??= loadOrCreateToken(path).then((key) => Redacted.make(key), (error: unknown) => {
      loading = undefined
      throw error
    })
    return loading
  }
  return {
    async mintCode() {
      await load()
      for (const [code, expiresAt] of codes) if (expiresAt <= now()) codes.delete(code)
      const code = randomBytes(24).toString("hex")
      codes.set(code, now() + CODE_LIFETIME_MS)
      return code
    },
    async redeem(code) {
      const expiresAt = code === undefined ? undefined : codes.get(code)
      if (code === undefined || expiresAt === undefined) return undefined
      codes.delete(code)
      if (expiresAt <= now()) return undefined
      const key = Redacted.value(await load())
      log.info("a browser exchanged a code of the web command for the hub's key")
      return key
    },
    async projectGrant(id, origin) {
      return createHmac("sha256", Redacted.value(await load())).update(JSON.stringify(["web-sessions", id, origin])).digest("hex")
    },
    async admits(key) {
      return key !== undefined && authorizeToken(key, Redacted.value(await load()))
    },
  }
}
